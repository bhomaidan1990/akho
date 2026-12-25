import { IndexingProgressUpdate } from "@continuedev/shared";
import { getProgressPercentage } from "./IndexingProgress";

export interface IndexingProgressBarProps {
  update: IndexingProgressUpdate;
}

function IndexingProgressBar({ update }: IndexingProgressBarProps) {
  // Show 100% red progress bar if indexing failed
  const progressPercentage =
    update.status === "failed" ? 100 : getProgressPercentage(update.progress);

  return (
    <div className="my-2 h-1 w-full overflow-hidden rounded-full bg-border">
      <div
        className={`h-full rounded-lg transition-all duration-200 ease-in-out ${
          update.status === "failed" ? "bg-error" : "bg-primary"
        }`}
        style={{
          width: `${progressPercentage}%`,
        }}
      />
    </div>
  );
}

export default IndexingProgressBar;
