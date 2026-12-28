import {
  SharedConfigSchema,
  modifyAnyConfigWithSharedConfig,
} from "@continuedev/shared/config/sharedConfig";
import {
  normalizeWebSearchOrder,
  WEB_SEARCH_ENGINES,
  WEB_SEARCH_STATE_LABELS,
  webSearchEngine,
  WebSearchEngineId,
  WebSearchStatus,
} from "@continuedev/shared/webSearch/engines";
import { DragEvent, useContext, useEffect, useMemo, useState } from "react";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import { updateConfig } from "../../../redux/slices/configSlice";
import { WebSearchEngineIcon as EngineIcon } from "../../../components/WebSearchEngineIcon";
import { ConfigHeader } from "../components/ConfigHeader";
import { WebReaderCard } from "./WebReaderCard";

function PlugIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="h-5 w-5 flex-shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0V8ZM12 17v5" />
    </svg>
  );
}

export function WebSearchSection() {
  const dispatch = useAppDispatch();
  const ideMessenger = useContext(IdeMessengerContext);
  const config = useAppSelector((state) => state.config.config);
  const selected = config.experimental?.webSearchPreset ?? "exa";
  const order = useMemo(
    () =>
      normalizeWebSearchOrder(config.experimental?.webSearchOrder, selected),
    [config.experimental?.webSearchOrder, selected],
  );
  const connected = useMemo(
    () => new Set(config.experimental?.webSearchConnectedEngines ?? []),
    [config.experimental?.webSearchConnectedEngines],
  );
  const [setupEngine, setSetupEngine] = useState<WebSearchEngineId>(selected);
  const [status, setStatus] = useState<WebSearchStatus>();
  const [credential, setCredential] = useState("");
  const [showCredential, setShowCredential] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [dragId, setDragId] = useState<WebSearchEngineId>();

  const refreshStatus = async () => {
    const result = await ideMessenger.request("webSearch/getStatus", undefined);
    if (result.status === "success") {
      setStatus(result.content);
    }
  };
  useEffect(() => {
    void refreshStatus();
    // Status is refreshed after save/connect actions below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const locked = Boolean(status?.environmentOverride);
  const definition = webSearchEngine(setupEngine);
  const engineStatus = status?.engines.find((e) => e.id === setupEngine);
  const isConnected = connected.has(setupEngine);

  const saveConfig = (update: SharedConfigSchema) => {
    dispatch(updateConfig(modifyAnyConfigWithSharedConfig(config, update)));
    ideMessenger.post("config/updateSharedConfig", update);
  };

  const setConnected = (id: WebSearchEngineId, value: boolean) => {
    const next = new Set(connected);
    if (value) next.add(id);
    else next.delete(id);
    return [...next];
  };

  const connect = async (id: WebSearchEngineId): Promise<boolean> => {
    setBusy(true);
    const result = await ideMessenger.request("webSearch/connect", {
      engine: id,
    });
    setBusy(false);
    if (result.status === "success") {
      setMessage(result.content.message);
      return true;
    }
    setMessage(result.error);
    return false;
  };

  const choose = async (id: WebSearchEngineId) => {
    if (locked) return;
    setSetupEngine(id);
    setCredential("");
    if (id === selected && connected.has(id)) return;
    if (await connect(id)) {
      saveConfig({
        webSearchPreset: id,
        webSearchOrder: normalizeWebSearchOrder(order, id),
        webSearchConnectedEngines: setConnected(id, true),
      });
      void refreshStatus();
    } else {
      setMessage(
        `${webSearchEngine(id).name} is not ready yet. ${webSearchEngine(selected).name} stays primary and fallback will inform you if an engine fails.`,
      );
    }
  };

  const toggleConnect = async () => {
    if (isConnected) {
      saveConfig({
        webSearchConnectedEngines: setConnected(setupEngine, false),
      });
      setMessage(`${definition.name} disconnected.`);
      return;
    }
    if (await connect(setupEngine)) {
      saveConfig({
        webSearchConnectedEngines: setConnected(setupEngine, true),
      });
      void refreshStatus();
    }
  };

  const saveCredential = async () => {
    if (!definition.credential || !credential.trim()) return;
    setBusy(true);
    const result = await ideMessenger.request("webSearch/setKey", {
      engine: setupEngine,
      apiKey: credential.trim(),
    });
    setBusy(false);
    if (result.status === "success") {
      setStatus(result.content);
      setCredential("");
      setMessage(`${definition.name} key saved in the system keychain.`);
      if (await connect(setupEngine)) {
        saveConfig({
          webSearchConnectedEngines: setConnected(setupEngine, true),
        });
      }
    } else {
      setMessage(result.error);
    }
  };

  const removeCredential = async () => {
    if (
      !window.confirm(
        `Remove the ${definition.name} key? Engine order stays, and fallback uses the next engine.`,
      )
    ) {
      return;
    }
    const result = await ideMessenger.request("webSearch/setKey", {
      engine: setupEngine,
      apiKey: "",
    });
    if (result.status === "success") {
      setStatus(result.content);
      saveConfig({
        webSearchConnectedEngines: setConnected(setupEngine, false),
      });
      setMessage(`${definition.name} key removed.`);
    } else {
      setMessage(result.error);
    }
  };

  const dropOn = (target: WebSearchEngineId) => {
    if (!dragId || dragId === target || locked) return;
    const next = order.filter((id) => id !== dragId);
    next.splice(next.indexOf(target), 0, dragId);
    saveConfig({
      webSearchPreset: next[0],
      webSearchOrder: next,
    });
    setSetupEngine(next[0]);
    setDragId(undefined);
  };

  return (
    <div className="mb-4 flex flex-col gap-5 text-sm">
      <ConfigHeader
        title="Web search"
        subtext="One generic engine component. The selected engine drives setup, order and fallback."
        className="mb-0"
      />
      {locked && (
        <div
          role="status"
          className="rounded-default border border-solid border-[#2fbf8f] bg-input px-3 py-2.5 text-xs"
        >
          Environment override: CONTINUE_WEB_SEARCH_PROVIDER=
          {status?.environmentOverride}. Cards are locked. Effective order:{" "}
          {status?.effectiveOrder.join(", ")}.
        </div>
      )}

      <div className="grid items-stretch gap-4 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <div>
          <div className="mb-2 text-2xs font-bold tracking-wide text-description-muted">
            SEARCH ENGINE
          </div>
          <div
            role="radiogroup"
            aria-label="Search engine"
            aria-describedby="web-search-help"
            className="grid grid-cols-1 gap-2 sm:grid-cols-2"
          >
            {WEB_SEARCH_ENGINES.map((engine) => {
              const checked = selected === engine.id;
              const state = status?.engines.find((e) => e.id === engine.id);
              return (
                <label
                  key={engine.id}
                  className={`flex cursor-pointer flex-col gap-2 rounded-default border border-solid p-3 ${checked ? "border-[#2fbf8f] bg-list-active text-list-active-foreground ring-1 ring-[#2fbf8f]" : "border-border bg-input text-input-foreground hover:bg-list-hover"} ${locked ? "cursor-not-allowed opacity-60" : ""}`}
                >
                  <span className="flex items-center gap-2.5">
                    <EngineIcon id={engine.id} />
                    <span className="min-w-0 flex-1">
                      <span
                        id={`web-search-${engine.id}`}
                        className="block font-semibold"
                      >
                        {engine.name}
                      </span>
                      <span className="block text-xs text-description">
                        {engine.summary}
                      </span>
                    </span>
                    <input
                      className="m-0 h-4 w-4 shrink-0 accent-[#159a72]"
                      type="radio"
                      name="web-search-engine"
                      checked={checked}
                      disabled={locked}
                      onChange={() => void choose(engine.id)}
                      aria-labelledby={`web-search-${engine.id}`}
                    />
                  </span>
                  <span className="flex flex-wrap gap-1">
                    {engine.sources.map((source) => (
                      <span
                        key={source}
                        className="rounded-full border border-solid border-border bg-background px-2 py-px text-2xs text-description"
                      >
                        {source}
                      </span>
                    ))}
                  </span>
                  <span className="text-2xs text-description-muted">
                    {state?.message ?? engine.readyStatus}
                  </span>
                </label>
              );
            })}
          </div>
          <p className="mb-0 mt-2 text-xs font-semibold text-[#2fbf8f]">
            Selected card sets the engine name and position 01 in the order.
          </p>
        </div>

        <section aria-label="Engine order" className="flex flex-col">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-2xs font-bold tracking-wide text-description-muted">
              ENGINE ORDER
            </span>
            <span className="text-2xs text-description-muted">
              Drag to reorder
            </span>
          </div>
          <ol className="m-0 flex flex-1 list-none flex-col gap-2 rounded-default border border-solid border-border bg-input p-3">
            {order.map((id, index) => (
              <li
                key={id}
                draggable={!locked}
                onDragStart={() => setDragId(id)}
                onDragOver={(event: DragEvent) => event.preventDefault()}
                onDrop={() => dropOn(id)}
                className={`flex flex-1 cursor-grab items-center gap-3 rounded-default border border-solid px-3 py-2 ${index === 0 ? "border-[#2fbf8f] bg-list-active" : "border-border bg-background"}`}
              >
                <span
                  className={`text-lg font-bold tabular-nums ${index === 0 ? "text-[#2fbf8f]" : "text-description-muted"}`}
                >
                  {String(index + 1).padStart(2, "0")}
                </span>
                <EngineIcon id={id} size="h-7 w-7" />
                <span className="min-w-0 flex-1 font-semibold">
                  {webSearchEngine(id).name}
                </span>
                {index === 0 && (
                  <span className="rounded-full border border-solid border-border px-2 py-px text-2xs text-description">
                    Primary
                  </span>
                )}
                <span aria-hidden="true" className="text-description-muted">
                  ⠿
                </span>
              </li>
            ))}
          </ol>
        </section>
      </div>

      <section
        aria-label={`Connect ${definition.name}`}
        className="rounded-default border border-solid border-border bg-input p-4 text-input-foreground"
      >
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="m-0 text-base font-semibold">
            Connect {definition.name}
          </h3>
          <span className="rounded-full border border-solid border-border px-2 py-px text-2xs text-description">
            {definition.typeLabel}
          </span>
          <span className="rounded-full border border-solid border-border px-2 py-px text-2xs text-description">
            {definition.toolLabel}
          </span>
        </div>
        <p className="mb-0 mt-1 text-xs text-description">
          Same panel for every engine. Title, fields and actions come from the
          selected engine definition. {definition.setupHelp}
        </p>
        <p className="mb-0 mt-3 flex items-center gap-2 text-sm font-semibold">
          <span
            aria-hidden="true"
            className={`h-2.5 w-2.5 rounded-full ${engineStatus?.state === "ready" ? "bg-[#2fbf8f]" : "bg-warning"}`}
          />
          {engineStatus
            ? `${WEB_SEARCH_STATE_LABELS[engineStatus.state]}: ${engineStatus.message}`
            : definition.readyStatus}
          {engineStatus?.creditsLeft !== undefined &&
            ` ${engineStatus.creditsLeft} credits left.`}
        </p>

        <div
          className={`mt-4 grid items-center gap-3 ${definition.credential ? "grid-cols-[minmax(0,1fr)_auto_auto]" : "grid-cols-[auto]"}`}
        >
          {definition.credential && (
            <span className="relative block min-w-0">
              <input
                type={showCredential ? "text" : "password"}
                aria-label={definition.credential.label}
                placeholder={definition.credential.label}
                autoComplete="off"
                value={credential}
                onChange={(event) => setCredential(event.target.value)}
                className="box-border h-11 w-full min-w-0 rounded-xl border border-solid border-input-border bg-background px-3 pr-10 text-sm text-foreground"
              />
              <button
                type="button"
                aria-label={showCredential ? "Hide key" : "Show key"}
                onClick={() => setShowCredential((value) => !value)}
                className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer border-none bg-transparent text-description"
              >
                ◉
              </button>
            </span>
          )}
          {definition.credential && (
            <button
              type="button"
              aria-label="Save key"
              disabled={busy || !credential.trim()}
              onClick={() => void saveCredential()}
              className="flex h-11 w-auto min-w-24 shrink-0 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-full border border-solid border-input-border bg-background px-6 text-sm font-semibold text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className="leading-none">Save</span>
              <span
                aria-hidden="true"
                className="text-xs leading-none text-[#2fbf8f]"
              >
                ✓
              </span>
            </button>
          )}
          <button
            type="button"
            disabled={busy || locked}
            onClick={() => void toggleConnect()}
            className={`flex h-11 w-auto min-w-40 shrink-0 cursor-pointer items-center justify-center gap-2.5 rounded-full px-6 text-sm font-bold disabled:cursor-not-allowed disabled:opacity-50 ${isConnected ? "hover:bg-warning/10 border border-solid border-warning bg-transparent text-warning" : "border-none bg-[#159a72] text-white hover:brightness-110"}`}
          >
            <PlugIcon />
            <span>{isConnected ? "Disconnect" : "Connect"}</span>
          </button>
          {definition.credential && engineStatus?.hasKey && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void removeCredential()}
              className="cursor-pointer border-none bg-transparent text-xs font-semibold text-warning hover:underline"
            >
              Remove key
            </button>
          )}
        </div>
        {definition.credential && (
          <p className="mb-0 mt-2 text-2xs text-description-muted">
            {definition.credential.help}
          </p>
        )}
        {message && (
          <p role="status" className="mb-0 mt-3 text-xs text-description">
            {message}
          </p>
        )}
      </section>

      <p
        id="web-search-help"
        className="m-0 break-words text-xs text-description"
      >
        Queries leave this device. If an engine fails, you are informed and
        Search Web automatically tries the next engine in your order. DDGS may
        send your query to other engines before the app can detect the switch
        and discard the results.
      </p>

      <WebReaderCard />
    </div>
  );
}
