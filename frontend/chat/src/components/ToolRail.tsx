import { GlobeAltIcon } from "@heroicons/react/24/outline";
import { Tool } from "@continuedev/shared";
import { modelSupportsReasoning } from "@continuedev/shared/llm/modelCapabilities";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { ComponentType } from "react";
import { isDesktopShell } from "../util";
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
import { ToolTip } from "./gui/Tooltip";
import { BrainIcon } from "./svg/BrainIcon";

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

export function ToolRail() {
  const dispatch = useAppDispatch();
  const model = useAppSelector(selectSelectedChatModel);
  const mode = useAppSelector((store) => store.session.mode);
  const isInEdit = useAppSelector((store) => store.session.isInEdit);
  const hasReasoningEnabled = useAppSelector(
    (store) => store.session.hasReasoningEnabled,
  );
  const tools = useAppSelector((store) => store.config.config.tools as Tool[]);
  const toolSettings = useAppSelector((store) => store.ui.toolSettings);
  const toolGroupSettings = useAppSelector(
    (store) => store.ui.toolGroupSettings,
  );

  const toolsAvailable = !isInEdit && mode !== "chat";
  const supportsReasoning = modelSupportsReasoning(model);

  const builtIns = toolsAvailable
    ? BUILT_IN_TOOLS.flatMap((entry) => {
        const tool = tools.find((t) => t.function.name === entry.toolName);
        return tool ? [{ ...entry, tool }] : [];
      })
    : [];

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
      {builtIns.map(({ tool, label, icon }) => {
        const enabled = isToolEnabled(tool);
        return (
          <RailButton
            key={tool.function.name}
            testId={`tool-rail-${tool.function.name}`}
            label={label}
            tooltip={`${enabled ? "Disable" : "Enable"} ${tool.displayTitle}`}
            icon={icon}
            enabled={enabled}
            onToggle={() => toggleTool(tool)}
          />
        );
      })}
    </nav>
  );
}
