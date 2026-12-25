import { IndexingProgressUpdate } from "@continuedev/shared";

export interface IndexingProgressSubtextProps {
  update: IndexingProgressUpdate;
  onClick: () => void;
}

const STATUS_TO_SUBTITLE_TEXT: Record<
  IndexingProgressUpdate["status"],
  string | undefined
> = {
  done: "Re-index workspace",
  loading: "",
  waiting: "",
  indexing: "Pause",
  paused: "Resume",
  failed: "Retry",
  disabled: "Open configuration",
  cancelled: "Restart",
};

function IndexingProgressSubtext({
  update,
  onClick,
}: IndexingProgressSubtextProps) {
  const showIndexingDesc = update.status === "indexing";

  return (
    <div className="flex justify-between">
      {STATUS_TO_SUBTITLE_TEXT[update.status] && (
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-sm text-foreground underline underline-offset-2"
          onClick={onClick}
        >
          {STATUS_TO_SUBTITLE_TEXT[update.status]}
        </button>
      )}

      <div className={`${showIndexingDesc ? "w-2/3" : "flex-1"}`}>
        {showIndexingDesc && (
          <span className="block truncate text-right text-xs text-lightgray">
            {update.desc}
          </span>
        )}
      </div>
    </div>
  );
}

export default IndexingProgressSubtext;
