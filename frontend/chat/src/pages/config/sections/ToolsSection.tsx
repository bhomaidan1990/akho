import {
  CheckCircleIcon,
  DocumentMagnifyingGlassIcon,
  MagnifyingGlassIcon,
  PencilSquareIcon,
} from "@heroicons/react/24/outline";
import { Tool } from "@continuedev/shared";
import {
  BUILT_IN_GROUP_NAME,
  BuiltInToolNames,
} from "@continuedev/shared/tools/builtIn";
import { ToolPolicy } from "@continuedev/shared/tools/terminalSecurity";
import { useMemo, useState } from "react";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import {
  DEFAULT_TOOL_SETTING,
  setToolPolicy,
  toggleToolGroupSetting,
  toolDefinition,
} from "../../../redux/slices/uiSlice";
import { ConfigHeader } from "../components/ConfigHeader";
import { PolicySwitch, ToolPolicyItem } from "../components/ToolPolicyItem";

export const MCP_ACCESS_TOOLS = new Set<string>([
  BuiltInToolNames.SearchMcpTools,
  BuiltInToolNames.CallMcpTool,
]);

export function duplicateToolNames(tools: Tool[]): Record<string, boolean> {
  const counts: Record<string, number> = {};
  for (const tool of tools) {
    counts[tool.function.name] = (counts[tool.function.name] ?? 0) + 1;
  }
  return Object.fromEntries(
    Object.entries(counts).map(([name, count]) => [name, count > 1]),
  );
}

export function ToolsSection() {
  const dispatch = useAppDispatch();
  const availableTools = useAppSelector((state) => state.config.config.tools);
  const mode = useAppSelector((state) => state.session.mode);
  const toolSettings = useAppSelector((state) => state.ui.toolSettings);
  const isGroupEnabled = useAppSelector(
    (state) => state.ui.toolGroupSettings[BUILT_IN_GROUP_NAME] !== "exclude",
  );
  const [filter, setFilter] = useState("");

  const builtInTools = useMemo(
    () =>
      availableTools.filter(
        (tool) =>
          tool.group === BUILT_IN_GROUP_NAME &&
          !MCP_ACCESS_TOOLS.has(tool.function.name),
      ),
    [availableTools],
  );
  const duplicateDetection = useMemo(
    () => duplicateToolNames(availableTools),
    [availableTools],
  );

  const policyOf = (tool: Tool): ToolPolicy =>
    toolSettings[tool.function.name] ??
    tool.defaultToolPolicy ??
    DEFAULT_TOOL_SETTING;

  const counts = { auto: 0, ask: 0, off: 0 };
  for (const tool of builtInTools) {
    const policy = policyOf(tool);
    if (policy === "allowedWithoutPermission") counts.auto++;
    else if (policy === "disabled") counts.off++;
    else counts.ask++;
  }

  const query = filter.trim().toLowerCase();
  const matches = (tool: Tool) =>
    !query ||
    [tool.displayTitle, tool.function.name, tool.function.description].some(
      (text) => text?.toLowerCase().includes(query),
    );
  const groups = [
    {
      id: "read",
      title: "Read and search",
      hint: "Every mode",
      Icon: DocumentMagnifyingGlassIcon,
      iconTile: "bg-sky-500/15 text-sky-400",
      tools: builtInTools.filter((tool) => tool.readonly),
    },
    {
      id: "change",
      title: "Make changes",
      hint: "Plan and Agent modes",
      Icon: PencilSquareIcon,
      iconTile: "bg-amber-500/15 text-amber-400",
      tools: builtInTools.filter((tool) => !tool.readonly),
    },
  ];
  const shownCount = builtInTools.filter(matches).length;

  const setGroupPolicy = (tools: Tool[], policy: ToolPolicy) => {
    for (const tool of tools) {
      dispatch(
        setToolPolicy({
          toolName: tool.function.name,
          policy,
          definition: toolDefinition(tool),
        }),
      );
    }
  };

  return (
    <div className="mb-4 flex flex-col gap-5 text-sm">
      <ConfigHeader
        title="Tools"
        subtext="Built-in tools the agent can use, and whether it asks you first. Tools from MCP servers are set under MCP Servers."
        className="mb-0"
      />

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-default border border-solid border-border bg-input px-3 py-2.5">
        <label className="flex min-w-0 flex-[1_1_12rem] items-center gap-2 rounded-md border border-solid border-input-border bg-background px-2 py-1">
          <MagnifyingGlassIcon className="h-3.5 w-3.5 flex-shrink-0 text-description-muted" />
          <input
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter tools"
            aria-label="Filter tools"
            className="min-w-0 flex-1 border-none bg-transparent p-0 text-xs text-input-foreground outline-none placeholder:text-input-placeholder"
          />
        </label>
        <span className="text-xs text-description" data-testid="tools-summary">
          <span className="text-success">{counts.auto} auto</span> ·{" "}
          {counts.ask} ask · {counts.off} off
        </span>
        <span
          role="status"
          className="inline-flex items-center gap-1 text-xs text-success"
          title="Every change is saved right away and kept after a restart"
        >
          <CheckCircleIcon className="h-4 w-4" />
          Saved
        </span>
      </div>

      {!isGroupEnabled && (
        <div className="-mt-2 flex items-center justify-between gap-3 rounded-default border border-solid border-border bg-input px-3 py-2 text-xs text-description">
          Built-in tools are turned off, so the agent cannot use any of them.
          <button
            type="button"
            className="cursor-pointer rounded-md border border-solid border-border bg-background px-2 py-0.5 text-xs text-foreground hover:bg-list-active"
            onClick={() =>
              dispatch(toggleToolGroupSetting(BUILT_IN_GROUP_NAME))
            }
          >
            Turn on
          </button>
        </div>
      )}

      {mode === "chat" && (
        <p className="m-0 -mt-2 text-xs text-description">
          Chat mode uses only the read and search tools.
        </p>
      )}

      {groups.map((group) => {
        const shown = group.tools.filter(matches);
        if (shown.length === 0) {
          return null;
        }
        const policies = new Set(group.tools.map(policyOf));
        const groupPolicy = policies.size === 1 ? [...policies][0] : undefined;
        return (
          <section key={group.id} aria-labelledby={`tools-${group.id}`}>
            <div className="mb-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 px-1">
              <span
                className={`flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md ${group.iconTile}`}
              >
                <group.Icon className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <h3
                  id={`tools-${group.id}`}
                  className="m-0 text-base font-semibold"
                >
                  {group.title}
                  <span className="ml-2 text-xs font-normal text-description-muted">
                    {group.tools.length}
                  </span>
                </h3>
                <span className="block text-xs text-description-muted">
                  {group.hint}
                </span>
              </span>
              {groupPolicy === undefined && (
                <span className="text-2xs text-description-muted">Mixed</span>
              )}
              <PolicySwitch
                label={`When all ${group.title.toLowerCase()} tools may run`}
                value={groupPolicy}
                testId={`tool-group-policy-${group.id}`}
                disabledReason={
                  isGroupEnabled ? undefined : "Built-in tools are turned off"
                }
                onChange={(policy) => setGroupPolicy(group.tools, policy)}
              />
            </div>
            <div className="divide-x-0 divide-y divide-solid divide-border overflow-hidden rounded-default border border-solid border-border bg-input">
              {shown.map((tool) => (
                <ToolPolicyItem
                  key={tool.uri + tool.function.name}
                  tool={tool}
                  duplicatesDetected={duplicateDetection[tool.function.name]}
                  isGroupEnabled={isGroupEnabled}
                />
              ))}
            </div>
          </section>
        );
      })}

      {shownCount === 0 && (
        <p className="m-0 text-center text-xs text-description">
          {builtInTools.length === 0
            ? "No built-in tools are loaded."
            : `No tool matches "${filter.trim()}".`}
        </p>
      )}
    </div>
  );
}
