// Design adapted from aaif-goose/goose (Apache-2.0), memory extension GUI.
// Reimplemented for Continue; no goose branding.
import { PencilIcon, TrashIcon } from "@heroicons/react/24/outline";
import type {
  MemoryFact,
  MemoryScope,
} from "@continuedev/shared/contracts/memory";
import { useCallback, useContext, useEffect, useState } from "react";
import { MemoryToggle } from "../../../components/mainInput/ContextStatus";
import ConfirmationDialog from "../../../components/dialogs/ConfirmationDialog";
import { MemorySuggestions } from "../../../components/memory/MemorySuggestions";
import { SourceChatLink } from "../../../components/memory/SourceChatLink";
import { Button, Card, EmptyState } from "../../../components/ui";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import { setDialogMessage, setShowDialog } from "../../../redux/slices/uiSlice";
import { loadMemorySuggestions } from "../../../redux/thunks/memory";
import { ConfigHeader } from "../components/ConfigHeader";

export function MemorySection() {
  const [scope, setScope] = useState<MemoryScope>("workspace");
  const [initialText, setInitialText] = useState("");
  const [keptCount, setKeptCount] = useState(0);
  return (
    <div className="flex flex-col">
      <ConfigHeader
        title="Memory"
        subtext="When on, Continue saves simple statements like 'We use pnpm' from your messages in this workspace and suggests facts from finished chats for you to review. Suggestions come from your summarize model, so a cloud model receives the chat text. Relevant facts and shared preferences are sent to your chat model. Storage is local, unencrypted JSON. Never enter secrets."
        showAddButton={false}
      />
      <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
        Workspace memory <MemoryToggle />
        <select
          aria-label="Memory scope"
          className="rounded bg-vsc-input-background p-1 text-vsc-foreground"
          value={scope}
          onChange={(event) => {
            setInitialText("");
            setScope(event.target.value as MemoryScope);
          }}
        >
          <option value="workspace">This workspace</option>
          <option value="personal">Personal preferences (shared)</option>
          <option value="legacy">Review old global facts</option>
        </select>
      </div>
      {scope === "workspace" && (
        <MemorySuggestions onKeep={() => setKeptCount((count) => count + 1)} />
      )}
      <MemoryFacts
        key={`${scope}-${keptCount}`}
        scope={scope}
        initialText={initialText}
        copyToWorkspace={(text) => {
          setInitialText(text);
          setScope("workspace");
        }}
      />
    </div>
  );
}

function MemoryFacts({
  scope,
  initialText,
  copyToWorkspace,
}: {
  scope: MemoryScope;
  initialText: string;
  copyToWorkspace: (text: string) => void;
}) {
  const ideMessenger = useContext(IdeMessengerContext);
  const enabled = useAppSelector((state) => state.ui.memoryEnabled);
  const dispatch = useAppDispatch();
  const [facts, setFacts] = useState<MemoryFact[]>([]);
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState(initialText);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    const result = await ideMessenger.request("memory/list", { scope });
    if (result.status === "success") {
      setFacts(result.content);
    } else {
      setError(result.error);
    }
    setLoading(false);
  }, [ideMessenger, scope]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const addFact = async () => {
    if (!draft.trim()) {
      return;
    }
    setError(null);
    const result = await ideMessenger.request("memory/add", {
      text: draft.trim(),
      scope,
    });
    if (result.status === "error") {
      // e.g. secret-looking facts are refused by core.
      setError(result.error);
      return;
    }
    setDraft("");
    await refresh();
  };

  const saveEdit = async (id: string) => {
    setError(null);
    const result = await ideMessenger.request("memory/update", {
      id,
      scope,
      text: editValue.trim(),
    });
    if (result.status === "error") {
      setError(result.error);
      return;
    }
    setEditingId(null);
    await refresh();
  };

  const deleteFact = async (id: string) => {
    const result = await ideMessenger.request("memory/delete", { id, scope });
    if (result.status === "error") {
      setError(result.error);
      return;
    }
    await refresh();
  };

  const visibleFacts = facts.filter(({ text }) =>
    text.toLowerCase().includes(search.trim().toLowerCase()),
  );

  const exportFacts = () => {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(facts, null, 2)], { type: "application/json" }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `memory-${scope}.json`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const confirmClear = () => {
    dispatch(
      setDialogMessage(
        <ConfirmationDialog
          title="Clear workspace memory"
          text="Delete all facts, suggestions and chat summaries of this workspace? Personal preferences and your chats stay."
          confirmText="Clear"
          onConfirm={async () => {
            const result = await ideMessenger.request(
              "memory/clear",
              undefined,
            );
            setError(result.status === "error" ? result.error : null);
            await refresh();
            await dispatch(loadMemorySuggestions());
          }}
        />,
      ),
    );
    dispatch(setShowDialog(true));
  };

  return (
    <div className="flex flex-col">
      {scope === "personal" && (
        <p className="text-sm">
          Only add preferences you want shared with every workspace where memory
          is on.
        </p>
      )}
      {scope === "legacy" && (
        <p className="text-sm">
          These old global facts are never recalled. Review and copy individual
          facts to this workspace, or delete them.
        </p>
      )}
      {!enabled && (
        <p className="text-sm">
          Memory is off. You can still inspect or delete facts.
        </p>
      )}
      {scope !== "legacy" && enabled && (
        <div className="mb-4 flex gap-2">
          <input
            className="min-w-0 flex-1 rounded-md border-none bg-vsc-input-background px-2 py-1 text-sm text-vsc-foreground"
            aria-label="New memory"
            placeholder={
              scope === "personal"
                ? "I prefer explanations in German"
                : "We use pnpm"
            }
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyUp={(e) => {
              if (e.key === "Enter") {
                void addFact();
              }
            }}
          />
          <Button variant="primary" size="sm" onClick={() => void addFact()}>
            {scope === "personal" ? "Share preference" : "Add"}
          </Button>
        </div>
      )}
      {error && <p className="mb-3 text-sm text-error">{error}</p>}
      {facts.length > 0 && (
        <div className="mb-2 flex gap-2">
          <input
            className="min-w-0 flex-1 rounded-md border-none bg-vsc-input-background px-2 py-1 text-sm text-vsc-foreground"
            aria-label="Search memory"
            placeholder="Search"
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <Button variant="secondary" size="sm" onClick={exportFacts}>
            Export
          </Button>
          {scope === "workspace" && (
            <Button variant="secondary" size="sm" onClick={confirmClear}>
              Clear
            </Button>
          )}
        </div>
      )}
      {loading ? (
        <p className="text-sm text-description">Loading memory...</p>
      ) : visibleFacts.length === 0 ? (
        <EmptyState
          message={
            facts.length ? "No matching facts." : "No facts in this scope."
          }
        />
      ) : (
        <Card className="!p-0">
          <div className="flex flex-col">
            {visibleFacts.map((fact) => (
              <div
                key={fact.id}
                className="flex items-center gap-2 border-0 border-b border-solid border-border px-3 py-2 last:border-b-0"
              >
                {enabled && editingId === fact.id ? (
                  <>
                    <input
                      className="min-w-0 flex-1 rounded-md border-none bg-vsc-input-background px-2 py-1 text-sm text-vsc-foreground"
                      aria-label="Edit memory"
                      type="text"
                      value={editValue}
                      autoFocus
                      onChange={(e) => setEditValue(e.target.value)}
                      onKeyUp={(e) => {
                        if (e.key === "Enter") {
                          void saveEdit(fact.id);
                        } else if (e.key === "Escape") {
                          setEditingId(null);
                        }
                      }}
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => void saveEdit(fact.id)}
                    >
                      Save
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setEditingId(null)}
                    >
                      Cancel
                    </Button>
                  </>
                ) : (
                  <>
                    <div className="min-w-0 flex-1 break-words text-sm">
                      {fact.text}
                      {fact.sessionId && (
                        <div>
                          <SourceChatLink sessionId={fact.sessionId} />
                        </div>
                      )}
                    </div>
                    {enabled && scope === "legacy" && (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => copyToWorkspace(fact.text)}
                      >
                        Copy to workspace
                      </Button>
                    )}
                    <span className="text-xs text-description-muted">
                      {new Date(fact.updatedAt).toLocaleDateString()}
                    </span>
                    <button
                      disabled={!enabled}
                      aria-label="Edit fact"
                      className="cursor-pointer border-none bg-transparent p-1"
                      onClick={() => {
                        setEditingId(fact.id);
                        setEditValue(fact.text);
                      }}
                    >
                      <PencilIcon className="h-4 w-4" />
                    </button>
                    <button
                      aria-label="Delete fact"
                      className="cursor-pointer border-none bg-transparent p-1"
                      onClick={() => void deleteFact(fact.id)}
                    >
                      <TrashIcon className="h-4 w-4" />
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}
