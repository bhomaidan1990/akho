import { ToolCallState } from "@continuedev/shared";
import { useEffect, useState } from "react";

// ls results carry a total-first header (issue #147). Label the call by
// entries shown of total, not by context-item count, which used to render
// a 200-entry truncated listing as "2 results".
function describeLsMeta(state: ToolCallState): string | undefined {
  if (state.toolCall?.function?.name !== "ls") {
    return undefined;
  }
  const shown = (state.output ?? []).filter((item) => !item.hidden);
  const listing = shown.find((item) => item.name === "File/folder list");
  if (!listing?.content) {
    return undefined;
  }
  const header = listing.content.match(
    /^(\d+) entries(?: matching "[^"]*" \(\d+ entries in folder before filtering\))? in .* \((?:showing (\d+)-(\d+) of \d+|showing none[^)]*|complete)(?:, (truncated|complete))?/,
  );
  if (header) {
    const total = Number(header[1]);
    const shownCount =
      header[2] && header[3] ? Number(header[3]) - Number(header[2]) + 1 : 0;
    if (header[4] === "truncated") {
      return `${shownCount} of ${total} entries, truncated`;
    }
    return `${total} ${total === 1 ? "entry" : "entries"}`;
  }
  // Legacy two-item output from before #147.
  const warning = shown.find((item) => item.name === "Truncation warning");
  const truncatedCount = warning?.content.match(
    /(\d+) ls entries were truncated/,
  );
  if (truncatedCount) {
    const lines = listing.content.split("\n").filter(Boolean).length;
    return `${lines} of ${lines + Number(truncatedCount[1])} entries, truncated`;
  }
  return undefined;
}

export function describeToolCallMeta(state: ToolCallState, now: number) {
  const parts: string[] = [];
  const shown = (state.output ?? []).filter((item) => !item.hidden);
  const lsMeta = state.status === "done" ? describeLsMeta(state) : undefined;
  if (lsMeta) {
    parts.push(lsMeta);
  } else if (state.status === "done" && shown.length > 1) {
    parts.push(`${shown.length} results`);
  } else if (
    state.status === "done" &&
    shown.length === 1 &&
    shown[0].content
  ) {
    const lines = shown[0].content.split("\n").length;
    parts.push(`${lines} line${lines === 1 ? "" : "s"}`);
  }
  if (state.startedAt && (state.endedAt || state.status === "calling")) {
    const ms = (state.endedAt ?? now) - state.startedAt;
    parts.push(`${(ms / 1000).toFixed(1)}s`);
  }
  return parts.join(" · ");
}

export function ToolCallMeta({
  toolCallState,
}: {
  toolCallState: ToolCallState;
}) {
  const [now, setNow] = useState(Date.now());
  const running = toolCallState.status === "calling";
  useEffect(() => {
    if (!running) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [running]);
  const text = describeToolCallMeta(toolCallState, running ? now : Date.now());
  if (!text) {
    return null;
  }
  const [head, ...rest] = text.split(" · ");
  const headIsResult = /(results?|entries|entry)/.test(head);
  return (
    <span
      className="whitespace-nowrap text-xs text-description"
      data-testid="tool-call-meta"
    >
      <span className={headIsResult ? "text-success" : undefined}>{head}</span>
      {rest.length > 0 ? ` · ${rest.join(" · ")}` : ""}
    </span>
  );
}
