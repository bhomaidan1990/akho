import { GlobeAltIcon } from "@heroicons/react/24/outline";
import { Tool } from "@continuedev/shared";
import { modelSupportsReasoning } from "@continuedev/shared/llm/modelCapabilities";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  normalizeWebSearchOrder,
  WEB_SEARCH_ENGINES,
  webSearchChipLabel,
  webSearchEngine,
  webSearchLowCredit,
  WebSearchEngineId,
  WebSearchStatus,
} from "@continuedev/shared/webSearch/engines";
import { ComponentType, useContext, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { IdeMessengerContext } from "../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../redux/hooks";
import { selectSelectedChatModel } from "../redux/slices/configSlice";
import { setHasReasoningEnabled } from "../redux/slices/sessionSlice";
import {
  DEFAULT_TOOL_SETTING,
  reasoningSettingKey,
  setReasoningSetting,
  setToolPolicy,
  toolDefinition,
} from "../redux/slices/uiSlice";
import { isDesktopShell } from "../util";
import { CONFIG_ROUTES } from "../util/navigation";
import { ToolTip } from "./gui/Tooltip";
import { BrainIcon } from "./svg/BrainIcon";
import { formatCredits } from "./WebReaderCredits";
import { WebSearchEngineIcon } from "./WebSearchEngineIcon";

type IconType = ComponentType<{ className?: string }>;

const BUILT_IN_TOOLS: { toolName: string; label: string; icon: IconType }[] = [
  { toolName: BuiltInToolNames.SearchWeb, label: "Web", icon: GlobeAltIcon },
];

interface RailButtonProps {
  label: string;
  tooltip: string;
  icon: IconType;
  enabled: boolean;
  onToggle: () => void;
  testId: string;
  disabled?: boolean;
}

function RailButton({
  label,
  tooltip,
  icon: Icon,
  enabled,
  onToggle,
  testId,
  disabled,
}: RailButtonProps) {
  const desktop = isDesktopShell();
  return (
    <ToolTip place={desktop ? "top" : "left"} content={tooltip}>
      <button
        type="button"
        data-testid={testId}
        aria-pressed={enabled}
        aria-label={tooltip}
        title={tooltip}
        aria-disabled={disabled}
        onClick={disabled ? undefined : onToggle}
        className={`relative flex h-[52px] w-[54px] flex-col items-center justify-center gap-1 rounded-[10px] border border-solid px-0 transition-colors duration-150 ${
          enabled
            ? "cursor-pointer border-[#7c8cff] bg-[#e3e7f7] text-foreground dark:border-[#4b56a8] dark:bg-[#1d2340]"
            : "cursor-pointer border-transparent bg-transparent text-description hover:text-foreground"
        } ${disabled ? "!cursor-not-allowed opacity-50" : ""}`}
      >
        <Icon className="h-5 w-5" />
        <span className="max-w-12 truncate text-[11px] leading-tight">
          {label}
        </span>
      </button>
    </ToolTip>
  );
}

/**
 * Latest completed search_web call as "toolCallId|engineId", so the
 * chip can name the engine that actually answered (fallback included)
 * and refresh credits after a search. Primitive selector output keeps
 * streaming rerenders out of the rail.
 */
function selectLatestSearch(store: {
  session: { history: { toolCallStates?: any[] }[] };
}): string {
  const history = store.session.history;
  for (let i = history.length - 1; i >= 0; i--) {
    const states = history[i].toolCallStates ?? [];
    for (let j = states.length - 1; j >= 0; j--) {
      const state = states[j];
      if (
        state.toolCall?.function?.name !== BuiltInToolNames.SearchWeb ||
        state.status !== "done"
      ) {
        continue;
      }
      const text = (state.output ?? [])
        .map((item: any) => item.content ?? "")
        .join("\n")
        .slice(0, 4000);
      const named =
        text.match(/Results below are from ([^.]+)\./)?.[1]?.trim() ??
        text.match(/^Source: ([^\n(]+)/m)?.[1]?.trim();
      const engine = WEB_SEARCH_ENGINES.find((e) => e.name === named);
      return `${state.toolCallId}|${engine?.id ?? ""}`;
    }
  }
  return "";
}

export function ToolRail() {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const location = useLocation();
  const ideMessenger = useContext(IdeMessengerContext);
  const model = useAppSelector(selectSelectedChatModel);
  const isInEdit = useAppSelector((store) => store.session.isInEdit);
  const hasReasoningEnabled = useAppSelector(
    (store) => store.session.hasReasoningEnabled,
  );
  const tools = useAppSelector((store) => store.config.config.tools as Tool[]);
  const experimental = useAppSelector(
    (store) => store.config.config.experimental,
  );
  const toolSettings = useAppSelector((store) => store.ui.toolSettings);
  const toolGroupSettings = useAppSelector(
    (store) => store.ui.toolGroupSettings,
  );
  const latestSearch = useAppSelector(selectLatestSearch);
  const [webStatus, setWebStatus] = useState<WebSearchStatus>();

  const selected = experimental?.webSearchPreset ?? "exa";
  const order = useMemo(
    () => normalizeWebSearchOrder(experimental?.webSearchOrder, selected),
    [experimental?.webSearchOrder, selected],
  );
  const orderKey = order.join(",");
  const connectedKey = (experimental?.webSearchConnectedEngines ?? []).join(
    ",",
  );

  // Search Web is readonly and active in Chat mode too, so its toggle
  // must stay visible there instead of disappearing with the mode.
  const toolsAvailable = !isInEdit;
  const supportsReasoning = modelSupportsReasoning(model);

  const builtIns = toolsAvailable
    ? BUILT_IN_TOOLS.flatMap((entry) => {
        const tool = tools.find((t) => t.function.name === entry.toolName);
        return tool ? [{ ...entry, tool }] : [];
      })
    : [];

  const hasWebTool = builtIns.length > 0;
  useEffect(() => {
    if (!hasWebTool) {
      return;
    }
    let cancelled = false;
    void ideMessenger
      .request("webSearch/getStatus", undefined)
      .then((result) => {
        if (!cancelled && result.status === "success") {
          setWebStatus(result.content);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // Refresh on mount, engine order or connection change, return from
    // Settings, and after a completed search. No polling.
  }, [
    hasWebTool,
    ideMessenger,
    orderKey,
    connectedKey,
    location.pathname,
    latestSearch,
  ]);

  // Engine that actually answered the latest search wins until the
  // user changes the order, then the new primary shows immediately.
  const [usedEngine, setUsedEngine] = useState<{
    id: WebSearchEngineId;
    orderKey: string;
  }>();
  useEffect(() => {
    const engineId = latestSearch.split("|")[1];
    if (engineId) {
      setUsedEngine({
        id: engineId as WebSearchEngineId,
        orderKey,
      });
    }
    // orderKey is read for the snapshot, not a trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestSearch]);

  if (!supportsReasoning && !builtIns.length) {
    return null;
  }

  const toggleReasoning = () => {
    dispatch(setHasReasoningEnabled(!hasReasoningEnabled));
    if (model) {
      dispatch(
        setReasoningSetting({
          modelTitle: reasoningSettingKey(model),
          enabled: !hasReasoningEnabled,
        }),
      );
    }
  };

  const isToolEnabled = (tool: Tool) => {
    const policy =
      toolSettings[tool.function.name] ??
      tool.defaultToolPolicy ??
      DEFAULT_TOOL_SETTING;
    return policy !== "disabled" && toolGroupSettings[tool.group] !== "exclude";
  };

  const toggleTool = (tool: Tool) => {
    const enabled = isToolEnabled(tool);
    dispatch(
      setToolPolicy({
        toolName: tool.function.name,
        policy: enabled
          ? "disabled"
          : (tool.defaultToolPolicy ?? DEFAULT_TOOL_SETTING),
        definition: toolDefinition(tool),
      }),
    );
  };

  const primaryId: WebSearchEngineId =
    webStatus?.environmentOverride ?? order[0] ?? selected;
  const displayId =
    usedEngine && usedEngine.orderKey === orderKey ? usedEngine.id : primaryId;
  const definition = webSearchEngine(displayId);
  const engineStatus = webStatus?.engines.find((e) => e.id === displayId);
  const anyConnected =
    connectedKey.length > 0 ||
    Boolean(webStatus?.environmentOverride) ||
    Boolean(webStatus?.engines.some((e) => e.connected));
  const selectEngine =
    webStatus !== undefined && !anyConnected && engineStatus?.state !== "ready";
  const chipLabel = selectEngine
    ? undefined
    : webSearchChipLabel(definition, engineStatus, (credits) =>
        formatCredits(credits),
      );
  const lowCredit = webSearchLowCredit(definition, engineStatus);
  const needsAttention =
    selectEngine ||
    lowCredit ||
    (engineStatus !== undefined && engineStatus.state !== "ready");

  return (
    <nav
      aria-label="Tools"
      data-testid="tool-rail"
      className={
        isDesktopShell()
          ? "task-tools"
          : "flex w-[70px] shrink-0 flex-col items-center gap-1.5 overflow-y-auto border-0 border-l border-solid border-vsc-input-border px-2 py-2.5"
      }
    >
      <span className="mb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-description">
        Tools
      </span>
      {model && (
        <RailButton
          testId="tool-rail-thinking"
          label="Think"
          tooltip={
            !supportsReasoning
              ? "This model does not support reasoning"
              : hasReasoningEnabled
                ? "Disable model reasoning"
                : "Enable model reasoning"
          }
          disabled={!supportsReasoning}
          icon={BrainIcon}
          enabled={supportsReasoning && !!hasReasoningEnabled}
          onToggle={toggleReasoning}
        />
      )}
      {builtIns.map(({ tool, label, icon: Icon }) => {
        const enabled = isToolEnabled(tool);
        return (
          <div
            key={tool.function.name}
            data-testid="web-engine-chip"
            className={`web-engine-chip flex max-w-full items-center rounded-[10px] border border-solid transition-colors duration-150 ${
              enabled
                ? "border-[#159a72]/60 bg-[#159a72]/10 text-foreground"
                : "border-transparent bg-transparent text-description"
            }`}
          >
            <ToolTip
              place={isDesktopShell() ? "top" : "left"}
              content={`${enabled ? "Disable" : "Enable"} ${tool.displayTitle}`}
            >
              <button
                type="button"
                data-testid={`tool-rail-${tool.function.name}`}
                aria-pressed={enabled}
                aria-label={`${enabled ? "Disable" : "Enable"} ${tool.displayTitle}`}
                title={`${enabled ? "Disable" : "Enable"} ${tool.displayTitle}`}
                onClick={() => toggleTool(tool)}
                className="flex cursor-pointer items-center gap-1.5 border-none bg-transparent px-2 py-1 text-inherit hover:text-foreground"
              >
                <Icon className="h-5 w-5 shrink-0" />
                <span className="text-[11px] leading-tight">{label}</span>
              </button>
            </ToolTip>
            <span
              aria-hidden="true"
              className="h-4 w-px shrink-0 bg-current opacity-25"
            />
            <button
              type="button"
              data-testid="tool-rail-web-engine"
              aria-label={
                selectEngine
                  ? "Select a Web search engine in Settings"
                  : `Web search engine ${definition.name}${
                      chipLabel ? `, ${chipLabel}` : ""
                    }. Open Web search settings`
              }
              title="Open Web search settings"
              onClick={() => navigate(CONFIG_ROUTES.WEBSEARCH)}
              className={`flex min-w-0 cursor-pointer items-center gap-1.5 border-none bg-transparent px-2 py-1 text-inherit hover:text-foreground ${
                enabled ? "" : "opacity-70"
              }`}
            >
              {!selectEngine && (
                <WebSearchEngineIcon id={displayId} size="h-4 w-4" />
              )}
              <span
                data-testid="tool-rail-web-engine-name"
                className={`max-w-24 truncate text-[11px] font-semibold leading-tight ${
                  selectEngine ? "text-[#e8b34b]" : ""
                }`}
              >
                {selectEngine ? "Select engine" : definition.name}
              </span>
              <span
                aria-hidden="true"
                data-testid="tool-rail-web-engine-dot"
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  !enabled
                    ? "bg-description opacity-50"
                    : needsAttention
                      ? "bg-[#e8b34b]"
                      : "bg-[#42c47c]"
                }`}
              />
              {chipLabel && (
                <span
                  data-testid="tool-rail-web-credit"
                  className={`hidden whitespace-nowrap text-[11px] tabular-nums leading-tight md:inline ${
                    lowCredit ? "font-semibold text-[#e8b34b]" : "opacity-80"
                  }`}
                >
                  {chipLabel}
                </span>
              )}
            </button>
          </div>
        );
      })}
    </nav>
  );
}
