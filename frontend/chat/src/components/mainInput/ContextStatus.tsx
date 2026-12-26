import { resolveAutoCompactSettings } from "@continuedev/shared/util/compactionPolicy";
import { BookmarkIcon, ServerIcon } from "@heroicons/react/24/outline";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import {
  setDialogMessage,
  setMemoryEnabled,
  setShowDialog,
} from "../../redux/slices/uiSlice";
import { loadMemorySuggestions } from "../../redux/thunks/memory";
import ContextXrayDialog from "../ContextXray/ContextXrayDialog";
import { ToolTip } from "../gui/Tooltip";

const compactTokens = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});

export function MemoryToggle() {
  const messenger = useContext(IdeMessengerContext);
  const dispatch = useAppDispatch();
  const enabled = useAppSelector((state) => state.ui.memoryEnabled);
  const waiting = useAppSelector((state) =>
    state.ui.memoryEnabled ? state.ui.memorySuggestions.length : 0,
  );
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void dispatch(loadMemorySuggestions());
    void messenger.request("memory/enabled", undefined).then((result) => {
      if (!active) return;
      if (result.status === "success")
        dispatch(setMemoryEnabled(result.content));
      else setError(result.error);
      setPending(false);
    });
    return () => {
      active = false;
    };
  }, [dispatch, messenger]);

  async function toggle() {
    setPending(true);
    const result = await messenger.request("memory/setEnabled", {
      enabled: !enabled,
    });
    if (result.status === "success") {
      dispatch(setMemoryEnabled(result.content));
      setError("");
    } else setError(result.error);
    setPending(false);
  }

  return (
    <button
      type="button"
      aria-label="Workspace memory"
      aria-pressed={!!enabled}
      title={
        error ||
        `Memory ${enabled ? "on" : "off"}. ${enabled ? "Stop" : "Enable"} automatic workspace saves and recall, including shared preferences.${waiting ? ` ${waiting} suggested to review in a new chat or Settings.` : ""}`
      }
      disabled={pending || enabled === undefined}
      onClick={() => void toggle()}
      className="flex w-fit shrink-0 cursor-pointer items-center gap-1 rounded border-none bg-transparent p-1 text-xs text-description hover:text-link focus-visible:outline disabled:opacity-50"
    >
      <span className="relative flex">
        <BookmarkIcon
          className={`h-4 w-4 ${enabled ? "fill-current text-link" : ""}`}
          aria-hidden="true"
        />
        {waiting > 0 && (
          <span
            data-testid="memory-suggestions-dot"
            className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-warning"
          />
        )}
      </span>
      {error ? "Unavailable" : enabled ? "On" : "Off"}
    </button>
  );
}

export function McpStatus() {
  const navigate = useNavigate();
  const statuses = useAppSelector(
    (state) => state.config.config.mcpServerStatuses,
  );
  const servers = statuses.filter((server) => server.status !== "disabled");
  if (!servers.length) return null;
  const connected = servers.filter(
    (server) => server.status === "connected",
  ).length;
  const failing = servers.some((server) => server.status === "error");
  return (
    <button
      type="button"
      data-testid="mcp-status"
      aria-label={`MCP servers: ${connected} of ${servers.length} connected`}
      title={servers
        .map((server) => `${server.name}: ${server.status}`)
        .join("\n")}
      onClick={() => navigate("/config?tab=mcp")}
      className="flex w-fit shrink-0 cursor-pointer items-center gap-1 rounded border-none bg-transparent p-1 text-xs text-description hover:text-link focus-visible:outline"
    >
      <ServerIcon
        className={`h-4 w-4 ${failing ? "text-warning" : connected ? "text-[#b7791f] dark:text-[#ffbf69]" : ""}`}
        aria-hidden="true"
      />
      MCP {connected}/{servers.length}
    </button>
  );
}

const ContextMeter = ({ showLabel }: { showLabel: boolean }) => {
  const dispatch = useAppDispatch();
  const contextPercentage = useAppSelector(
    (state) => state.session.contextPercentage,
  );
  const breakdown = useAppSelector((state) => state.session.contextBreakdown);
  const selectedChatModel = useAppSelector(
    (state) => state.config.config.selectedModelByRole.chat?.model,
  );
  const provider = useAppSelector(
    (state) => state.config.config.selectedModelByRole.chat?.provider,
  );
  const previousHistoryLength = useRef<number | null>(null);
  const previousSelectedChatModel = useRef<string | null>(null);
  const history = useAppSelector((state) => state.session.history);
  const percent = Math.round((contextPercentage ?? 0) * 100);
  const isPruned = useAppSelector((state) => state.session.isPruned);
  // Primitive selectors: resolveAutoCompactSettings returns a fresh object.
  const autoCompactEnabled = useAppSelector(
    (state) =>
      resolveAutoCompactSettings(state.config.config.experimental).enabled,
  );
  const autoCompactThresholdPercent = useAppSelector(
    (state) =>
      resolveAutoCompactSettings(state.config.config.experimental)
        .thresholdPercent,
  );

  const isDifferentModelAndSameHistory = useMemo(() => {
    if (!selectedChatModel) return false;
    // only reset if history changes
    if (previousHistoryLength.current !== history.length) {
      previousHistoryLength.current = history.length;
      previousSelectedChatModel.current = selectedChatModel;
      return false;
    }
    return previousSelectedChatModel.current !== selectedChatModel;
  }, [history.length, selectedChatModel]);

  if (contextPercentage === undefined) {
    return null;
  }

  // if user changed to a different model, we shouldn't show the context status until the user sends a new message
  if (isDifferentModelAndSameHistory) {
    return null;
  }

  const barColorClass = isPruned
    ? "bg-error"
    : autoCompactEnabled && percent >= autoCompactThresholdPercent
      ? "bg-warning"
      : "bg-description";

  const windowTokens = breakdown?.contextLength;
  const requiredTokens = breakdown
    ? (breakdown.demandTokens ?? breakdown.totalTokens) +
      (breakdown.outputReserve ?? 0)
    : 0;
  const sourceName =
    breakdown?.contextLengthSource === "loaded"
      ? "Ollama loaded ctx"
      : breakdown?.contextLengthSource === "configured"
        ? "configured ctx"
        : breakdown?.contextLengthSource === "approved-growth"
          ? "approved growth ctx"
          : breakdown?.contextLengthSource === "model-default"
            ? "model default ctx"
            : provider === "ollama"
              ? "Ollama ctx"
              : "model ctx";
  const trained = breakdown?.trainedContextLength;
  const capacity = windowTokens
    ? `Current session only: required ctx ${requiredTokens.toLocaleString("en")} / ${sourceName} ${windowTokens.toLocaleString("en")}` +
      (trained && trained !== windowTokens
        ? ` (trained max ${trained.toLocaleString("en")})`
        : "")
    : undefined;
  const overWindow = !!windowTokens && requiredTokens > windowTokens;

  const openXray = () => {
    dispatch(setDialogMessage(<ContextXrayDialog />));
    dispatch(setShowDialog(true));
  };

  return (
    <div className="flex items-center gap-1.5">
      <ToolTip
        closeEvents={{
          mouseleave: true,
          click: true,
          mouseup: false,
        }}
        clickable
        content={
          <div className="flex flex-col gap-0 text-left text-xs">
            <span className="inline-block">
              {`${percent}% of context filled.`}
            </span>
            {capacity && <span className="inline-block">{capacity}</span>}
            {isPruned && (
              <span className="inline-block">
                {`Oldest messages are being removed.`}
              </span>
            )}
            <button
              type="button"
              className="inline-block cursor-pointer border-none bg-transparent p-0 text-left text-inherit underline hover:text-link"
              onClick={openXray}
            >
              Open Context X-Ray
            </button>
          </div>
        }
      >
        <div
          className="relative h-[14px] w-[7px] cursor-pointer rounded-[1px] border-[0.5px] border-solid border-command-border md:h-[10px] md:w-[5px]"
          onClick={openXray}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openXray();
            }
          }}
          role="button"
          tabIndex={0}
          data-testid="context-xray-button"
          aria-label={`Context ${percent}% full. Open Context X-Ray`}
          title="Context X-Ray"
        >
          <div
            className={`transition-height absolute bottom-0 left-0 w-full duration-300 ease-in-out ${barColorClass}`}
            style={{ height: `${Math.min(100, percent)}%` }}
          />
        </div>
      </ToolTip>
      {showLabel &&
        (capacity ? (
          <span
            data-testid="context-capacity"
            title={capacity}
            className={`tabular-nums ${overWindow ? "text-error" : ""}`}
          >
            {compactTokens.format(requiredTokens)} /{" "}
            {compactTokens.format(windowTokens!)} ctx
          </span>
        ) : (
          <span>{percent}% context</span>
        ))}
    </div>
  );
};

export default function ContextStatus({
  showLabel = false,
}: {
  showLabel?: boolean;
}) {
  return (
    <>
      {showLabel && <MemoryToggle />}
      <ContextMeter showLabel={showLabel} />
    </>
  );
}
