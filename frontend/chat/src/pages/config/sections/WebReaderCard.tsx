import {
  SharedConfigSchema,
  modifyAnyConfigWithSharedConfig,
} from "@continuedev/shared/config/sharedConfig";
import { WebReaderMode } from "@continuedev/shared/webSearch/engines";
import { FormEvent, useContext, useState } from "react";
import {
  formatCredits,
  useWebReaderStatus,
} from "../../../components/WebReaderCredits";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import { updateConfig } from "../../../redux/slices/configSlice";

const MODES: { id: WebReaderMode; label: string; help: string }[] = [
  {
    id: "automatic",
    label: "Automatic",
    help: "Crawl4AI when credits are available, free reader otherwise.",
  },
  {
    id: "free",
    label: "Free only",
    help: "Always use the free built-in reader.",
  },
  {
    id: "crawl4ai",
    label: "Crawl4AI only",
    help: "Only Crawl4AI. Errors are reported instead of switching.",
  },
];

export function WebReaderCard() {
  const dispatch = useAppDispatch();
  const messenger = useContext(IdeMessengerContext);
  const config = useAppSelector((state) => state.config.config);
  const mode = config.experimental?.webReaderMode ?? "automatic";
  const { status, setStatus, refresh } = useWebReaderStatus();
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState("");

  const chooseMode = (next: WebReaderMode) => {
    const update: SharedConfigSchema = { webReaderMode: next };
    dispatch(updateConfig(modifyAnyConfigWithSharedConfig(config, update)));
    messenger.post("config/updateSharedConfig", update);
    void refresh();
  };

  const saveKey = async (key: string) => {
    setBusy(true);
    const result = await messenger.request("webReader/setKey", { apiKey: key });
    if (result.status === "success") {
      setStatus(result.content);
      setApiKey("");
      setSaveError("");
    } else {
      setSaveError(result.error);
    }
    setBusy(false);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void saveKey(apiKey.trim());
  };

  const error = saveError || status?.error;

  return (
    <section
      aria-label="Web page reader"
      className="flex flex-col gap-3 rounded-default border border-solid border-border bg-input p-4 text-input-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="m-0 text-sm font-semibold">Web page reader</h3>
          <p className="m-0 mt-1 text-xs text-description">
            Independent from the search engine. Reader setup opens only here.
          </p>
        </div>
        {status?.hasKey && (
          <div className="text-right">
            <div
              data-testid="web-reader-balance"
              className="text-lg font-semibold tabular-nums"
            >
              {formatCredits(status.creditsLeft)}
            </div>
            <div className="text-2xs text-description-muted">
              {status.mode === "paid"
                ? "Crawl4AI in use"
                : "Free reader in use"}
            </div>
          </div>
        )}
      </div>

      <div
        role="radiogroup"
        aria-label="Web page reader mode"
        className="grid grid-cols-1 gap-2 sm:grid-cols-3"
      >
        {MODES.map((option) => (
          <label
            key={option.id}
            className={`cursor-pointer rounded-default border border-solid p-3 ${mode === option.id ? "border-[#2fbf8f] bg-list-active ring-1 ring-[#2fbf8f]" : "border-border bg-background hover:bg-list-hover"}`}
          >
            <span className="flex items-center gap-2 font-semibold">
              <input
                type="radio"
                name="web-reader-mode"
                checked={mode === option.id}
                onChange={() => chooseMode(option.id)}
                className="m-0 h-4 w-4 accent-[#159a72]"
              />
              {option.label}
            </span>
            <span className="mt-1 block text-xs text-description">
              {option.help}
            </span>
          </label>
        ))}
      </div>

      {status?.hasKey ? (
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => void refresh()}
            className="flex h-11 w-40 cursor-pointer items-center justify-center rounded-full border border-solid border-input-border bg-background px-4 text-sm font-semibold text-foreground disabled:opacity-50"
          >
            Refresh credits
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void saveKey("")}
            className="cursor-pointer border-none bg-transparent text-xs font-semibold text-error"
          >
            Remove key
          </button>
        </div>
      ) : (
        <form onSubmit={submit} className="flex flex-wrap items-center gap-3">
          <input
            type="password"
            aria-label="Crawl4AI API key"
            placeholder="Crawl4AI API key"
            autoComplete="off"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            className="h-11 min-w-56 flex-1 rounded-xl border border-solid border-input-border bg-background px-3 text-sm text-foreground"
          />
          <button
            type="submit"
            aria-label="Save key"
            disabled={busy || !apiKey.trim()}
            className="flex h-11 w-28 cursor-pointer flex-col items-center justify-center rounded-full border border-solid border-input-border bg-background px-4 text-sm font-semibold text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className="leading-none">Save</span>
            <span
              aria-hidden="true"
              className="text-xs leading-none text-[#2fbf8f]"
            >
              ✓
            </span>
          </button>
        </form>
      )}

      {error && (
        <p role="alert" className="m-0 break-words text-xs text-warning">
          {error}
        </p>
      )}
      <p className="m-0 text-2xs text-description-muted">
        With a key, the address of each public page you or the agent read goes
        to api.crawl4ai.com. Local and private addresses are never sent.
      </p>
    </section>
  );
}
