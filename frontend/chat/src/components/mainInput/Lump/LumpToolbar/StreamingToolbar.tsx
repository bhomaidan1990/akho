import { getMetaKeyLabel, isDesktopShell } from "../../../../util";
import { GeneratingIndicator } from "./GeneratingIndicator";

interface StreamingToolbarProps {
  onStop: () => void;
  displayText?: string;
}

export function StreamingToolbar({
  onStop,
  displayText = "Stop",
}: StreamingToolbarProps) {
  // Desktop shows the design progress bar + composer Stop instead.
  if (isDesktopShell()) {
    return null;
  }

  return (
    <div className="flex w-full items-center justify-between">
      <GeneratingIndicator />
      <div
        onClick={onStop}
        className="cursor-pointer px-1.5 py-0.5 text-2xs hover:brightness-125"
      >
        <span className="text-description">{displayText}</span>
        <span className="ml-1 text-description-muted opacity-75">
          {getMetaKeyLabel()}⌫
        </span>
      </div>
    </div>
  );
}
