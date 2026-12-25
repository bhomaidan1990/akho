import type {
  MemoryFact,
  MemoryScope,
} from "@continuedev/shared/contracts/memory";
import { BookmarkIcon } from "@heroicons/react/24/outline";
import { useCallback, useContext, useEffect, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useAppSelector } from "../../redux/hooks";
import { SourceChatLink } from "./SourceChatLink";

type StoredFact = MemoryFact & { scope: MemoryScope };

export function UsedMemories({ index }: { index: number }) {
  const texts = useAppSelector(
    (state) =>
      state.session.history
        .slice(0, index)
        .findLast((item) => item.message.role === "user")?.recalledMemory,
  );
  const [open, setOpen] = useState(false);
  if (!texts?.length) return null;
  return (
    <details
      data-testid="used-memories"
      className="px-2 pt-1"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-xs text-description hover:text-link">
        <BookmarkIcon className="h-4 w-4" aria-hidden="true" />
        Used {texts.length} {texts.length === 1 ? "memory" : "memories"}
      </summary>
      {open && <UsedMemoryList texts={texts} />}
    </details>
  );
}

function UsedMemoryList({ texts }: { texts: string[] }) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [stored, setStored] = useState<StoredFact[]>();
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    const facts: StoredFact[] = [];
    for (const scope of ["workspace", "personal"] as const) {
      const result = await ideMessenger.request("memory/list", { scope });
      if (result.status === "error") return setError(result.error);
      facts.push(...result.content.map((fact) => ({ ...fact, scope })));
    }
    setStored(facts);
  }, [ideMessenger]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const forget = async ({ id, scope }: StoredFact) => {
    const result = await ideMessenger.request("memory/delete", { id, scope });
    setError(result.status === "error" ? result.error : "");
    await refresh();
  };

  return (
    <div className="flex flex-col gap-1 py-2 pl-5 pr-2 text-xs">
      {error && <span className="text-error">{error}</span>}
      {texts.map((text) => {
        const fact = stored?.find(
          (item) => item.text.replace(/\s+/g, " ").trim() === text,
        );
        return (
          <div key={text} className="flex items-start gap-2">
            <div className="min-w-0 flex-1 break-words">
              {text}
              <div className="text-description-muted">
                {fact?.sessionId && (
                  <SourceChatLink sessionId={fact.sessionId} />
                )}
                {fact?.scope === "personal" && "Personal preference"}
                {stored && !fact && "Changed or forgotten since"}
              </div>
            </div>
            {fact && (
              <button
                type="button"
                aria-label={`Forget: ${text}`}
                className="cursor-pointer border-none bg-transparent p-0 text-xs text-description [font-family:inherit] hover:text-error"
                onClick={() => void forget(fact)}
              >
                Forget
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
