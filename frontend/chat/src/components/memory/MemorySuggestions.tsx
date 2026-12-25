import { useContext, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { loadMemorySuggestions } from "../../redux/thunks/memory";
import { Button, Card } from "../ui";
import { SourceChatLink } from "./SourceChatLink";

export function MemorySuggestions({
  limit = Infinity,
  onKeep,
}: {
  limit?: number;
  onKeep?: () => void;
}) {
  const ideMessenger = useContext(IdeMessengerContext);
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const enabled = useAppSelector((state) => state.ui.memoryEnabled);
  const suggestions = useAppSelector((state) => state.ui.memorySuggestions);
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  const [error, setError] = useState("");

  useEffect(() => {
    void dispatch(loadMemorySuggestions());
  }, [dispatch]);

  const finish = async (
    result: { status: "success" } | { status: "error"; error: string },
  ) => {
    setError(result.status === "error" ? result.error : "");
    if (result.status === "success") setEditing(undefined);
    await dispatch(loadMemorySuggestions());
  };

  const keep = async (id: string) => {
    const text = editing?.id === id ? editing.text.trim() : undefined;
    const result = await ideMessenger.request("memory/keepSuggestion", {
      id,
      text,
    });
    await finish(result);
    if (result.status === "success") onKeep?.();
  };

  if (!suggestions.length && !error) return null;
  const hidden = suggestions.length - limit;
  return (
    <section aria-label="Suggested memories" className="mb-4">
      <h3 className="mb-2 mt-0 text-sm">Worth remembering</h3>
      {error && <p className="text-sm text-error">{error}</p>}
      {suggestions.length > 0 && (
        <Card className="!p-0">
          {suggestions
            .slice(0, limit)
            .map(({ id, text, sessionId, sessionTitle, replaces }) => {
              const isEditing = editing?.id === id;
              return (
                <div
                  key={id}
                  className="flex flex-wrap items-center gap-2 border-0 border-b border-solid border-border px-3 py-2 last:border-b-0"
                >
                  <div className="min-w-48 flex-1 break-words text-sm">
                    {isEditing ? (
                      <input
                        aria-label="Edit suggestion"
                        autoFocus
                        className="box-border w-full rounded-md border-none bg-vsc-input-background px-2 py-1 text-sm text-vsc-foreground"
                        value={editing.text}
                        onChange={(event) =>
                          setEditing({ id, text: event.target.value })
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && editing.text.trim())
                            void keep(id);
                          if (event.key === "Escape") setEditing(undefined);
                        }}
                      />
                    ) : (
                      text
                    )}
                    <div className="text-xs text-description-muted">
                      <SourceChatLink
                        sessionId={sessionId}
                        title={sessionTitle}
                      />
                      {replaces && ` Replaces: ${replaces.text}`}
                    </div>
                  </div>
                  <div className="flex gap-1">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!enabled || (isEditing && !editing.text.trim())}
                      onClick={() => void keep(id)}
                    >
                      Keep
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!enabled}
                      onClick={() =>
                        setEditing(isEditing ? undefined : { id, text })
                      }
                    >
                      {isEditing ? "Cancel" : "Edit"}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={async () =>
                        finish(
                          await ideMessenger.request(
                            "memory/dismissSuggestion",
                            { id },
                          ),
                        )
                      }
                    >
                      Dismiss
                    </Button>
                  </div>
                </div>
              );
            })}
        </Card>
      )}
      {hidden > 0 && (
        <button
          type="button"
          className="mt-1 cursor-pointer border-none bg-transparent p-0 text-xs text-description [font-family:inherit] hover:text-link"
          onClick={() => navigate("/config?tab=memory")}
        >
          {hidden} more in Settings
        </button>
      )}
    </section>
  );
}
