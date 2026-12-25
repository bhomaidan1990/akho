import type { WebReaderStatus } from "@continuedev/shared/contracts/webReader";
import { BoltIcon } from "@heroicons/react/24/outline";
import { useCallback, useContext, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { IdeMessengerContext } from "../context/IdeMessenger";
import { useWebviewListener } from "../hooks/useWebviewListener";

const creditFormat = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });

export function formatCredits(credits: number | undefined): string {
  return credits === undefined
    ? "Credits unknown"
    : `${creditFormat.format(credits)} credits`;
}

export function useWebReaderStatus() {
  const messenger = useContext(IdeMessengerContext);
  const [status, setStatus] = useState<WebReaderStatus>();

  const refresh = useCallback(async () => {
    const result = await messenger.request("webReader/getStatus", undefined);
    if (result.status === "success") {
      setStatus(result.content);
    }
  }, [messenger]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useWebviewListener("webReader/status", async (next) => setStatus(next), []);

  return { status, setStatus, refresh };
}

export function WebReaderCredits() {
  const navigate = useNavigate();
  const { status } = useWebReaderStatus();
  if (!status?.hasKey) return null;
  const paid = status.mode === "paid";
  const credits = formatCredits(status.creditsLeft);
  return (
    <button
      type="button"
      data-testid="web-reader-credits"
      aria-label={`Crawl4AI: ${credits}, ${paid ? "paid" : "free"} page reader in use`}
      title={
        paid
          ? "Web pages are read with Crawl4AI. The free reader takes over when credits run out."
          : "Web pages are read with the free built-in reader. Crawl4AI resumes when credits are available."
      }
      onClick={() => navigate("/config?tab=websearch")}
      className="flex w-fit shrink-0 cursor-pointer items-center gap-1 rounded border-none bg-transparent p-1 text-xs tabular-nums text-description hover:text-link focus-visible:outline"
    >
      <BoltIcon
        className={`h-4 w-4 ${paid ? "text-[#b7791f] dark:text-[#ffbf69]" : ""}`}
        aria-hidden="true"
      />
      {credits}
      {!paid && " · Free"}
    </button>
  );
}
