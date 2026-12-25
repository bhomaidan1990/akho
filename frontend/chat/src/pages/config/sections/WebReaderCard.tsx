import { FormEvent, useContext, useState } from "react";
import { Button } from "../../../components/ui";
import {
  formatCredits,
  useWebReaderStatus,
} from "../../../components/WebReaderCredits";
import { IdeMessengerContext } from "../../../context/IdeMessenger";

export function WebReaderCard() {
  const messenger = useContext(IdeMessengerContext);
  const { status, setStatus, refresh } = useWebReaderStatus();
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState("");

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
      className="flex flex-col gap-3 rounded-default border border-solid border-border bg-input p-3 text-input-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="m-0 text-sm font-semibold">Web page reader</h3>
          <p className="m-0 mt-1 text-xs text-description">
            {status?.hasKey
              ? status.mode === "paid"
                ? "Reading pages with Crawl4AI. Switches to the free reader when credits run out."
                : "Reading pages with the free built-in reader. Switches back when credits are available."
              : "Reading pages with the free built-in reader. Add a Crawl4AI key to also read pages that need JavaScript or block simple readers."}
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

      {status?.hasKey ? (
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void refresh()}
          >
            Refresh credits
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void saveKey("")}
          >
            Remove key
          </Button>
        </div>
      ) : (
        <form onSubmit={submit} className="flex items-center gap-2">
          <input
            type="password"
            aria-label="Crawl4AI API key"
            placeholder="Crawl4AI API key"
            autoComplete="off"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            className="min-w-0 flex-1 rounded border border-solid border-border bg-background px-2 py-1 text-sm text-foreground"
          />
          <Button type="submit" disabled={busy || !apiKey.trim()}>
            Save key
          </Button>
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
