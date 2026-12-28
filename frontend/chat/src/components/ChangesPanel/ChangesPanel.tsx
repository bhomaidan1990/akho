import {
  ChevronDownIcon,
  ChevronRightIcon,
  DocumentIcon,
  FolderOpenIcon,
} from "@heroicons/react/24/outline";
import { getUriPathBasename } from "@continuedev/shared/util/uri";
import { PencilSquareIcon } from "@heroicons/react/24/outline";
import { useContext, useEffect, useMemo, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useAppSelector } from "../../redux/hooks";
import AcceptRejectDiffButtons from "../AcceptRejectDiffButtons";
import FileIcon from "../FileIcon";
import {
  getApplyStateDiffCount,
  getReviewableApplyStates,
  groupConversationFileChanges,
  PendingFileChanges,
} from "./changes";
import type { DiffSummary } from "./diffStats";
import { diffStatsWorker } from "./diffStatsWorker";

const MAX_DIFF_TRANSACTIONS_PER_FILE = 16;

function fileStatus(file: PendingFileChanges) {
  if (!file.applyStates.length) return "created";
  if (file.applyStates.some((state) => state.status === "done"))
    return "pending";
  if (file.applyStates.some((state) => state.status !== "closed"))
    return "applying";
  return Array.from(
    new Set(
      file.applyStates.map((state) =>
        state.txOutcome === "applied"
          ? "accepted"
          : (state.txOutcome ?? "closed"),
      ),
    ),
  ).join(", ");
}

function canOpen(file: PendingFileChanges) {
  return (
    !file.applyStates.length ||
    file.applyStates.some(
      (state) =>
        state.kind !== "create" ||
        state.status === "done" ||
        state.txOutcome === "applied",
    )
  );
}

function Stats({
  file,
  summary,
}: {
  file: PendingFileChanges;
  summary?: DiffSummary;
}) {
  if (!summary || (summary.added === 0 && summary.removed === 0)) {
    return file.created ? (
      <span className="text-success">new</span>
    ) : (
      <span className="text-description">
        {file.diffCount} {file.diffCount === 1 ? "change" : "changes"}
      </span>
    );
  }
  return (
    <span className="whitespace-nowrap font-mono text-xs">
      {summary.added > 0 && (
        <span className="text-success">+{summary.added}</span>
      )}
      {summary.added > 0 && summary.removed > 0 && " "}
      {summary.removed > 0 && (
        <span className="text-error">-{summary.removed}</span>
      )}
    </span>
  );
}

/**
 * In-chat "Edited N files" card (desktop design): per-file mono rows with
 * +N/-N and accept/reject squares; review happens in the Changes panel.
 */
export function EditedFilesCard({ onReview }: { onReview: () => void }) {
  const applyStates = useAppSelector(
    (state) => state.session.codeBlockApplyStates.states,
  );
  const history = useAppSelector((state) => state.session.history);
  const historyToolCalls = useMemo(
    () => history.flatMap((item) => item.toolCallStates ?? []),
    [history],
  );
  const files = useMemo(
    () => groupConversationFileChanges(applyStates, historyToolCalls, true),
    [applyStates, historyToolCalls],
  );
  if (files.length === 0) {
    return null;
  }
  return (
    <section
      aria-label="Edited files"
      data-testid="edited-files-card"
      className="mx-4 my-2 rounded-xl border border-solid border-vsc-input-border bg-[#f1f3f8] dark:bg-[#10131a]"
    >
      <div className="flex items-center gap-2 px-4 py-2.5">
        <PencilSquareIcon
          className="h-4 w-4 text-description"
          aria-hidden="true"
        />
        <span className="text-[13px] font-medium">
          Edited {files.length} {files.length === 1 ? "file" : "files"}
        </span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={onReview}
          className="cursor-pointer border-0 bg-transparent text-xs text-link hover:underline"
        >
          {applyStates.some((state) => state.status === "done")
            ? "Review changes"
            : "View changes"}
        </button>
      </div>
      {files.map((file) => {
        const reviewable = getReviewableApplyStates(file.applyStates);
        return (
          <div
            key={file.filepath}
            className="flex items-center gap-3 border-0 border-t border-solid border-vsc-input-border px-4 py-2"
          >
            <span
              className="min-w-0 flex-1 truncate font-mono text-[13px]"
              title={file.filepath}
            >
              {getUriPathBasename(file.filepath)}
            </span>
            <Stats file={file} />
            <span className="text-xs text-description">{fileStatus(file)}</span>
            {reviewable.length > 0 && (
              <AcceptRejectDiffButtons
                applyStates={reviewable}
                variant="icon"
                testIdPrefix={`edited-card-file-${file.filepath}`}
              />
            )}
          </div>
        );
      })}
    </section>
  );
}

export function ChangesPanel({
  variant = "inline",
}: {
  variant?: "inline" | "aside";
}) {
  const ideMessenger = useContext(IdeMessengerContext);
  const applyStates = useAppSelector(
    (state) => state.session.codeBlockApplyStates.states,
  );
  const history = useAppSelector((state) => state.session.history);
  const historyToolCalls = useMemo(
    () => history.flatMap((item) => item.toolCallStates ?? []),
    [history],
  );
  const [expanded, setExpanded] = useState(true);
  const [activeFile, setActiveFile] = useState<string | undefined>();

  const reviewableStates = useMemo(
    () => getReviewableApplyStates(applyStates),
    [applyStates],
  );
  const files = useMemo(
    () =>
      groupConversationFileChanges(
        applyStates,
        historyToolCalls,
        variant === "aside",
      ),
    [applyStates, historyToolCalls, variant],
  );

  const active =
    variant === "aside"
      ? (files.find((file) => file.filepath === activeFile) ??
        files.find((file) => file.filepath === reviewableStates[0]?.filepath) ??
        files[0])
      : undefined;
  const [activeDiffStats, setActiveDiffStats] = useState<{
    filepath: string;
    summary: DiffSummary;
  } | null>(null);

  useEffect(() => {
    if (variant !== "aside" || !active) {
      setActiveDiffStats(null);
      return;
    }

    let current = true;
    setActiveDiffStats(null);
    const transactions = active.applyStates.filter(
      (state) =>
        (state.status === "done" ||
          (state.status === "closed" && state.txOutcome === "applied")) &&
        state.originalFileContent !== undefined &&
        state.fileContent !== undefined,
    );
    if (
      transactions.length === 0 ||
      transactions.length > MAX_DIFF_TRANSACTIONS_PER_FILE
    ) {
      return () => {
        current = false;
      };
    }

    void Promise.all(
      transactions.map((state) =>
        diffStatsWorker.request(
          state.txId ?? state.streamId,
          state.originalFileContent,
          state.fileContent,
        ),
      ),
    )
      .then((summaries) => {
        if (!current) return;
        const available = summaries.filter(
          (summary): summary is DiffSummary => summary !== null,
        );
        if (available.length !== transactions.length) {
          setActiveDiffStats(null);
          return;
        }
        setActiveDiffStats({
          filepath: active.filepath,
          summary: available.reduce(
            (total, summary) => ({
              added: total.added + summary.added,
              removed: total.removed + summary.removed,
            }),
            { added: 0, removed: 0 },
          ),
        });
      })
      .catch(() => {
        if (current) setActiveDiffStats(null);
      });

    return () => {
      current = false;
    };
  }, [variant, active?.filepath, active?.applyStates]);

  const activeSummary =
    activeDiffStats && activeDiffStats.filepath === active?.filepath
      ? activeDiffStats.summary
      : undefined;

  if (files.length === 0 && variant === "inline") {
    return null;
  }

  const totalDiffs = files.reduce((total, file) => total + file.diffCount, 0);

  const openFile = async ({ filepath, applyStates }: PendingFileChanges) => {
    if (variant === "aside") {
      ideMessenger.post("showFile", {
        filepath,
        txId: getReviewableApplyStates(applyStates)[0]?.txId,
      });
      return;
    }
    try {
      await ideMessenger.ide.openFile(filepath);
    } catch (error) {
      console.error(`Failed to open changed file ${filepath}`, error);
    }
  };

  const fileRows = files.map((file) => {
    const reviewable = getReviewableApplyStates(file.applyStates);
    const isApplying = file.applyStates.some(
      (state) => state.status === "streaming" || state.status === "not-started",
    );
    return (
      <div
        key={file.filepath}
        className="flex min-w-0 items-center gap-2 border-b border-border px-2 py-1.5 last:border-b-0"
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 border-none bg-transparent p-0 text-left text-xs text-foreground hover:brightness-125"
          onClick={() => void openFile(file)}
          title={file.filepath}
        >
          <FileIcon filename={file.filepath} height="16px" width="16px" />
          <span className="truncate">{getUriPathBasename(file.filepath)}</span>
          <span className="ml-auto flex-shrink-0 text-description">
            {file.diffCount}
          </span>
        </button>
        {file.created && (
          <span className="flex-shrink-0 text-2xs text-success">New</span>
        )}
        {isApplying && (
          <span className="flex-shrink-0 text-2xs text-description">
            Applying
          </span>
        )}
        {reviewable.length > 0 && (
          <AcceptRejectDiffButtons
            applyStates={reviewable}
            testIdPrefix={`changes-panel-file-${file.filepath}`}
          />
        )}
      </div>
    );
  });

  if (variant === "aside") {
    return (
      <aside
        aria-label="Changes"
        data-testid="changes-panel"
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto"
      >
        <div className="flex flex-wrap items-center gap-2 border-0 border-b border-solid border-vsc-input-border px-3.5 py-2.5">
          <span className="text-sm font-semibold">
            {reviewableStates.length ? "Pending review" : "Changes"}
          </span>
          <span className="rounded-full bg-vsc-input-background px-2 py-0.5 text-xs text-description">
            {files.length} {files.length === 1 ? "file" : "files"}
          </span>
          {activeSummary &&
            (activeSummary.added > 0 || activeSummary.removed > 0) && (
              <span
                className="font-mono text-xs"
                aria-label={`Selected file: ${activeSummary.added} added, ${activeSummary.removed} removed`}
              >
                {activeSummary.added > 0 && (
                  <span className="text-success">+{activeSummary.added}</span>
                )}
                {activeSummary.added > 0 && activeSummary.removed > 0 && " "}
                {activeSummary.removed > 0 && (
                  <span className="text-error">-{activeSummary.removed}</span>
                )}
              </span>
            )}
          <span className="flex-1" />
          {reviewableStates.length > 0 && (
            <AcceptRejectDiffButtons
              applyStates={reviewableStates}
              variant="labeled"
              testIdPrefix="changes-panel-all"
            />
          )}
        </div>
        {files.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-1.5 p-6 text-center text-description">
            <DocumentIcon className="h-7 w-7" aria-hidden="true" />
            <span className="text-sm text-foreground">No edits yet</span>
            <span className="text-xs">
              Files the agent changes appear here for review.
            </span>
          </div>
        ) : (
          <>
            <div
              role="tablist"
              aria-label="Changed files"
              className="flex flex-none overflow-x-auto border-0 border-b border-solid border-vsc-input-border [scrollbar-width:thin]"
            >
              {files.map((file) => (
                <button
                  key={file.filepath}
                  type="button"
                  role="tab"
                  aria-selected={file.filepath === active?.filepath}
                  title={file.filepath}
                  onClick={() => setActiveFile(file.filepath)}
                  className={`flex h-8 flex-none items-center gap-1.5 whitespace-nowrap border-none bg-transparent px-3 text-xs [font-family:inherit] ${
                    file.filepath === active?.filepath
                      ? "text-foreground"
                      : "text-description hover:text-foreground"
                  }`}
                >
                  <FileIcon
                    filename={file.filepath}
                    height="16px"
                    width="16px"
                  />
                  {getUriPathBasename(file.filepath)}
                  <Stats
                    file={file}
                    summary={
                      file.filepath === active?.filepath
                        ? activeSummary
                        : undefined
                    }
                  />
                </button>
              ))}
            </div>
            {reviewableStates.length > 0 && (
              <div className="px-3.5 pt-2 text-xs text-description">
                Select a transaction to open its full diff in the editor.
              </div>
            )}
            {active && (
              <div className="flex flex-wrap items-center gap-2 border-b border-border px-3.5 py-2 text-xs">
                <span
                  className="min-w-0 flex-1 truncate font-mono text-description"
                  title={active.filepath}
                >
                  {active.filepath.replace(/^file:\/\//, "")}
                </span>
                <span className="text-description">{fileStatus(active)}</span>
                {!active.applyStates.length && canOpen(active) && (
                  <button
                    type="button"
                    className="min-h-6 cursor-pointer border-none bg-transparent p-0 text-xs text-link [font-family:inherit] hover:underline"
                    onClick={() => void openFile(active)}
                  >
                    Open in editor
                  </button>
                )}
              </div>
            )}
            {active?.applyStates.length ? (
              <div
                aria-label={`Transactions for ${getUriPathBasename(active.filepath)}`}
                className="min-h-0 flex-1 overflow-auto"
              >
                {active.applyStates.map((state, index) => {
                  const txId = state.txId ?? state.streamId;
                  const transaction: PendingFileChanges = {
                    ...active,
                    applyStates: [state],
                    diffCount: getApplyStateDiffCount(state),
                    created: state.kind === "create",
                  };
                  const reviewable = state.status === "done";
                  return (
                    <div
                      key={txId}
                      className="flex min-w-0 items-center gap-2 border-b border-border px-3.5 py-2 last:border-b-0"
                    >
                      <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                        {state.txId
                          ? `Transaction ${state.txId.slice(0, 8)}`
                          : `Change ${index + 1}`}
                      </span>
                      <Stats file={transaction} />
                      <span className="text-xs text-description">
                        {fileStatus(transaction)}
                      </span>
                      {canOpen(transaction) && (
                        <button
                          type="button"
                          className="min-h-6 cursor-pointer border-none bg-transparent p-0 text-xs text-link [font-family:inherit] hover:underline"
                          aria-label={
                            reviewable
                              ? `Open review ${txId} in editor`
                              : `Open ${getUriPathBasename(active.filepath)} in editor`
                          }
                          onClick={() => void openFile(transaction)}
                        >
                          Open
                        </button>
                      )}
                      {reviewable && (
                        <AcceptRejectDiffButtons
                          applyStates={[state]}
                          variant="file"
                          testIdPrefix={`changes-panel-transaction-${txId}`}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="flex items-center gap-1 px-3.5 py-3 text-xs text-description">
                No transaction details available.
              </div>
            )}
          </>
        )}
      </aside>
    );
  }

  return (
    <section
      className="mx-1.5 mb-1 rounded-md border border-border bg-vsc-input-background"
      aria-label="Workspace changes"
      data-testid="changes-panel"
    >
      <div className="flex min-h-9 items-center gap-2 px-2 py-1">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 border-none bg-transparent p-0 text-left text-xs font-semibold text-foreground"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
        >
          {expanded ? (
            <ChevronDownIcon className="h-3.5 w-3.5 flex-shrink-0" />
          ) : (
            <ChevronRightIcon className="h-3.5 w-3.5 flex-shrink-0" />
          )}
          <span>Changes</span>
          <span className="font-normal text-description">
            {files.length} {files.length === 1 ? "file" : "files"} ·{" "}
            {totalDiffs} {totalDiffs === 1 ? "change" : "changes"}
          </span>
        </button>
        {reviewableStates.length > 0 && (
          <AcceptRejectDiffButtons
            applyStates={reviewableStates}
            testIdPrefix="changes-panel-all"
          />
        )}
      </div>

      {expanded && (
        <div className="flex flex-col border-t border-border">
          {fileRows}
          <div className="flex items-center gap-1 px-2 py-1 text-2xs text-description">
            <FolderOpenIcon className="h-3 w-3" />
            Review changes in the editor before accepting them.
          </div>
        </div>
      )}
    </section>
  );
}
