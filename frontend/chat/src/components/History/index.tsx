import { BaseSessionMetadata } from "@continuedev/shared";
import type { SessionSearchResult } from "@continuedev/shared/contracts/history";
import MiniSearch from "minisearch";
import React, {
  Fragment,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Shortcut from "../gui/Shortcut";

import { XMarkIcon } from "@heroicons/react/24/solid";
import { useNavigate } from "react-router-dom";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import {
  newSession,
  setAllSessionMetadata,
} from "../../redux/slices/sessionSlice";
import { setDialogMessage, setShowDialog } from "../../redux/slices/uiSlice";
import {
  discardAllRuns,
  refreshSessionMetadata,
} from "../../redux/thunks/session";
import { isSessionInCurrentWorkspace } from "../../redux/util/sessionWorkspace";
import { getFontSize, getPlatform } from "../../util";
import { ROUTES } from "../../util/navigation";
import ConfirmationDialog from "../dialogs/ConfirmationDialog";
import { Button } from "../ui";
import { HistoryTableRow } from "./HistoryTableRow";
import { groupSessionsByDate, parseDate } from "./util";

export function History() {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const ideMessenger = useContext(IdeMessengerContext);

  const [searchTerm, setSearchTerm] = useState("");
  // Full-text (title + message body) results from core, debounced.
  // Null = not searched yet for the current term; title search below
  // covers the instant-feedback gap.
  const [fullTextResults, setFullTextResults] = useState<
    SessionSearchResult[] | null
  >(null);

  useEffect(() => {
    const query = searchTerm.trim();
    if (!query) {
      setFullTextResults(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      const result = await ideMessenger.request("history/search", {
        query,
        limit: 50,
      });
      if (!cancelled && result.status === "success") {
        setFullTextResults(
          result.content.filter((session) =>
            isSessionInCurrentWorkspace(session.workspaceDirectory),
          ),
        );
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchTerm, ideMessenger]);

  const minisearch = useRef<MiniSearch>(
    new MiniSearch({
      fields: ["title"],
      storeFields: ["title", "sessionId", "id"],
    }),
  ).current;

  const allSessionMetadata = useAppSelector(
    (state) => state.session.allSessionMetadata,
  );
  const isSessionMetadataLoading = useAppSelector(
    (state) => state.session.isSessionMetadataLoading,
  );

  useEffect(() => {
    try {
      minisearch.removeAll();
      minisearch.addAll(
        allSessionMetadata.map((session) => ({
          title: session.title,
          sessionId: session.sessionId,
          id: session.sessionId,
        })),
      );
    } catch (e) {
      console.log("error adding sessions to minisearch", e);
    }
  }, [allSessionMetadata]);

  const platform = useMemo(() => getPlatform(), []);

  const snippetBySessionId = useMemo(() => {
    const map = new Map<string, string>();
    for (const result of fullTextResults ?? []) {
      map.set(result.sessionId, result.snippet);
    }
    return map;
  }, [fullTextResults]);

  const filteredAndSortedSessions: BaseSessionMetadata[] = useMemo(() => {
    // Full-text results (title + body) win once core has answered;
    // they arrive ranked by score.
    if (searchTerm.trim() && fullTextResults) {
      const byId = new Map(
        allSessionMetadata.map((session) => [session.sessionId, session]),
      );
      return fullTextResults.map(
        (result) =>
          byId.get(result.sessionId) ?? {
            sessionId: result.sessionId,
            title: result.title,
            dateCreated: result.dateCreated,
            workspaceDirectory: result.workspaceDirectory,
            messageCount: result.messageCount,
          },
      );
    }
    // 1. Exact phrase matching
    const exactResults = minisearch.search(searchTerm, {
      fuzzy: false,
    });

    // 2. Fuzzy matching with higher tolerance
    const fuzzyResults = minisearch.search(searchTerm, {
      fuzzy: 0.3,
    });

    // 3. Prefix matching for partial words
    const prefixResults = minisearch.search(searchTerm, {
      prefix: true,
      fuzzy: 0.2,
    });

    // Combine results, with exact matches having higher priority
    const allResults = [
      ...exactResults.map((r) => ({ ...r, priority: 3 })),
      ...fuzzyResults.map((r) => ({ ...r, priority: 2 })),
      ...prefixResults.map((r) => ({ ...r, priority: 1 })),
    ];

    // Remove duplicates while preserving highest priority
    const uniqueResultsMap = new Map<string, any>();
    allResults.forEach((result) => {
      const existing = uniqueResultsMap.get(result.id);
      if (!existing || existing.priority < result.priority) {
        uniqueResultsMap.set(result.id, result);
      }
    });
    const uniqueResults = Array.from(uniqueResultsMap.values());

    const sessionIds = uniqueResults
      .sort((a, b) => b.priority - a.priority || b.score - a.score)
      .map((result) => result.id);

    return allSessionMetadata
      .filter((session) => {
        return searchTerm === "" || sessionIds.includes(session.sessionId);
      })
      .sort(
        (a, b) =>
          parseDate(b.dateCreated).getTime() -
          parseDate(a.dateCreated).getTime(),
      );
  }, [allSessionMetadata, searchTerm, minisearch, fullTextResults]);

  const sessionGroups = useMemo(() => {
    return groupSessionsByDate(filteredAndSortedSessions);
  }, [filteredAndSortedSessions]);

  const showClearSessionsDialog = () => {
    dispatch(
      setDialogMessage(
        <ConfirmationDialog
          title={`Clear sessions`}
          text={`Are you sure you want to permanently delete all chat sessions, including the current chat session?`}
          onConfirm={async () => {
            // optimistic update
            dispatch(setAllSessionMetadata([]));
            await dispatch(discardAllRuns());

            // actual update + refresh
            await ideMessenger.request("history/clear", undefined);
            void dispatch(refreshSessionMetadata({}));

            // start a new session
            dispatch(newSession());
            navigate(ROUTES.HOME);
          }}
        />,
      ),
    );
    dispatch(setShowDialog(true));
  };

  return (
    <div
      style={{ fontSize: getFontSize() }}
      className="flex flex-1 flex-col overflow-auto overflow-x-hidden px-3"
    >
      <div className="relative my-2 mt-4 flex justify-center space-x-2">
        <input
          className="flex-1 rounded-md border border-none bg-vsc-input-background py-1 pl-2 pr-8 text-sm text-vsc-foreground outline-none focus:outline-none"
          ref={searchInputRef}
          placeholder="Search past sessions (titles and messages)"
          aria-label="Search past sessions"
          type="text"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
        />
        {searchTerm && (
          <button
            type="button"
            aria-label="Clear history search"
            title="Clear search"
            className="duration-50 absolute right-3 top-1/2 flex h-5 w-5 -translate-y-1/2 transform cursor-pointer items-center justify-center rounded-full border-none bg-transparent p-0.5 text-vsc-foreground transition-colors hover:bg-vsc-background"
            onClick={() => {
              setSearchTerm("");
              if (searchInputRef.current) {
                searchInputRef.current.focus();
              }
            }}
          >
            <XMarkIcon aria-hidden="true" className="h-4 w-4" />
          </button>
        )}
      </div>

      <div className="thin-scrollbar flex w-full flex-1 flex-col overflow-y-auto">
        {filteredAndSortedSessions.length === 0 && (
          <div className="m-3 text-center">
            {isSessionMetadataLoading ? (
              "Loading Sessions..."
            ) : (
              <>
                No past sessions found. To start a new session, either click the
                "+" button or use the keyboard shortcut:{" "}
                <Shortcut>meta L</Shortcut>
              </>
            )}
          </div>
        )}

        <table className="flex w-full flex-1 flex-col">
          <tbody className="">
            {sessionGroups.map((group, groupIndex) => (
              <Fragment key={group.label}>
                <tr
                  className={`user-select-none sticky mb-1 ml-3 flex justify-start text-left text-xs font-semibold text-description ${
                    groupIndex === 0 ? "mt-2" : "mt-5"
                  }`}
                >
                  <td colSpan={3}>{group.label}</td>
                </tr>
                {group.sessions.map((session, sessionIndex) => (
                  <HistoryTableRow
                    key={session.sessionId}
                    sessionMetadata={session}
                    index={sessionIndex}
                    snippet={snippetBySessionId.get(session.sessionId)}
                  />
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex flex-col items-end justify-center border-0 border-t border-solid border-border px-2 py-3 text-xs">
        <Button variant="secondary" size="sm" onClick={showClearSessionsDialog}>
          Clear chats
        </Button>
        <span
          className="text-2xs text-description"
          data-testid="history-sessions-note"
        >
          Chat history is saved to{" "}
          <span className="italic">
            {platform === "windows"
              ? "%USERPROFILE%/.continue"
              : "~/.continue/sessions"}
          </span>
        </span>
      </div>
    </div>
  );
}
