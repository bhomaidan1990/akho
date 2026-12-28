import {
  effectiveContextPercentage,
  resolveAutoCompactSettings,
} from "@continuedev/shared/util/compactionPolicy";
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
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ left: number; bottom: number }>();
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Used means activated: disabled servers are not in use and stay out
  // of the list. Activated servers show their real connection status.
  const servers = statuses.filter((server) => server.status !== "disabled");
  const connected = servers.filter(
    (server) => server.status === "connected",
  ).length;
  const failing = servers.some((server) => server.status === "error");

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    const onMouseDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onResize = () => setOpen(false);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  const toggle = (event: React.MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    // Fixed positioning above the button, like the Web engine picker,
    // so the list opens in place without covering the prompt controls
    // beside it or navigating to Settings.
    setAnchor({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 308)),
      bottom: window.innerHeight - rect.top + 8,
    });
    setOpen((value) => !value);
  };

  const statusDot = (status: string) =>
    status === "connected"
      ? "bg-[#42c47c]"
      : status === "error"
        ? "bg-error"
        : status === "connecting" || status === "authenticating"
          ? "bg-[#e8b34b]"
          : "bg-description opacity-50";

  return (
    <div ref={rootRef} className="relative flex shrink-0">
      <button
        type="button"
        ref={buttonRef}
        data-testid="mcp-status"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`MCP servers: ${connected} of ${servers.length} connected. Show used MCP servers`}
        title="Used MCP servers"
        onClick={toggle}
        className="flex w-fit shrink-0 cursor-pointer items-center gap-1 rounded border-none bg-transparent p-1 text-xs text-description hover:text-link focus-visible:outline"
      >
        <ServerIcon
          className={`h-4 w-4 ${failing ? "text-warning" : connected ? "text-[#b7791f] dark:text-[#ffbf69]" : ""}`}
          aria-hidden="true"
        />
        MCP {connected}/{servers.length}
      </button>
      {open && anchor && (
        <div
          role="dialog"
          aria-label="Used MCP servers"
          data-testid="mcp-used-list"
          style={{ left: anchor.left, bottom: anchor.bottom }}
          className="fixed z-[1000] flex max-h-[min(420px,calc(100vh-32px))] w-[300px] max-w-[calc(100vw-16px)] flex-col gap-1 overflow-y-auto rounded-xl border border-solid border-border bg-vsc-input-background p-2 text-foreground shadow-lg"
        >
          <p className="m-0 px-2 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-description">
            Used MCP servers
          </p>
          {servers.length === 0 ? (
            <p
              data-testid="mcp-used-empty"
              className="m-0 px-2 py-1 text-xs text-description"
            >
              No MCP servers in use.
            </p>
          ) : (
            servers.map((server) => (
              <div
                key={server.id ?? server.name}
                data-testid={`mcp-used-${server.name}`}
                className="flex items-center gap-2 rounded-lg px-2 py-2 text-xs"
              >
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDot(server.status)}`}
                />
                <span className="min-w-0 flex-1 truncate font-semibold">
                  {server.name}
                </span>
                <span className="shrink-0 text-description">
                  {server.status}
                </span>
                {Array.isArray(server.tools) && (
                  <span className="shrink-0 tabular-nums text-description">
                    {server.tools.length}{" "}
                    {server.tools.length === 1 ? "tool" : "tools"}
                  </span>
                )}
              </div>
            ))
          )}
          <button
            type="button"
            data-testid="mcp-open-settings"
            onClick={() => {
              setOpen(false);
              navigate("/config?tab=mcp");
            }}
            className="hover:bg-foreground/5 cursor-pointer rounded-lg border-none bg-transparent px-2 py-2 text-left text-xs text-description hover:text-link"
          >
            MCP settings
          </button>
        </div>
      )}
    </div>
  );
}

const ContextMeter = ({ showLabel }: { showLabel: boolean }) => {
  const dispatch = useAppDispatch();
  const storedContextPercentage = useAppSelector(
    (state) => state.session.contextPercentage,
  );
  const breakdown = useAppSelector((state) => state.session.contextBreakdown);
  const currentWindow = useAppSelector((state) => {
    const model = state.config.config.selectedModelByRole.chat;
    return model?.effectiveContextLength ?? model?.contextLength;
  });
  const contextPercentage = effectiveContextPercentage({
    storedPercentage: storedContextPercentage,
    breakdown,
    currentWindow,
  });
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

  const windowTokens = currentWindow ?? breakdown?.contextLength;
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
            {compactTokens.format(windowTokens!)}{" "}
            {breakdown?.contextLengthSource === "loaded"
              ? "loaded ctx"
              : breakdown?.contextLengthSource === "configured"
                ? "configured ctx"
                : breakdown?.contextLengthSource === "approved-growth"
                  ? "approved growth ctx"
                  : breakdown?.contextLengthSource === "model-default"
                    ? "default ctx"
                    : "ctx"}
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
