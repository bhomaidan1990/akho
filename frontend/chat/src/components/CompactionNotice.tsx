import { resolveAutoCompactSettings } from "@continuedev/shared/util/compactionPolicy";
import { useEffect, useRef, useState } from "react";
import { useAppSelector } from "../redux/hooks";
import { RootState } from "../redux/store";
import {
  currentContextPercentage,
  shouldAutoCompactBeforeSend,
} from "../redux/thunks/compactBeforeSend";
import { useCompactConversation } from "../util/compactConversation";

type Tone = "info" | "warning" | "success" | "error";

function selectRemainingPercent(state: RootState): number | undefined {
  const contextPercentage = currentContextPercentage(state);
  const settings = resolveAutoCompactSettings(state.config.config.experimental);
  if (!settings.enabled || contextPercentage === undefined) {
    return undefined;
  }
  if (shouldAutoCompactBeforeSend(state)) {
    return 0;
  }
  const remaining =
    settings.thresholdPercent - Math.round(contextPercentage * 100);
  return remaining > 0 && remaining <= 20 ? remaining : undefined;
}

export default function CompactionNotice() {
  const sessionId = useAppSelector((state) => state.session.id);
  const historyLength = useAppSelector((state) => state.session.history.length);
  const isStreaming = useAppSelector((state) => state.session.isStreaming);
  const remaining = useAppSelector(selectRemainingPercent);
  const isCompacting = useAppSelector((state) =>
    Object.values(state.session.compactionLoading).some(Boolean),
  );
  const compaction = useAppSelector(
    (state) =>
      state.session.history.findLast((item) => item.conversationSummary)
        ?.compaction,
  );
  const compactConversation = useCompactConversation();

  const [dismissed, setDismissed] = useState<string>();
  const [result, setResult] = useState<{ tone: Tone; message: string }>();
  const started = useRef<{ sessionId: string; createdAt?: number }>(undefined);

  useEffect(() => {
    if (isCompacting) {
      started.current ??= { sessionId, createdAt: compaction?.createdAt };
      setResult(undefined);
      return;
    }
    const before = started.current;
    started.current = undefined;
    if (!before) {
      return;
    }
    if (before.sessionId !== sessionId) {
      return;
    }
    setResult(
      compaction && compaction.createdAt !== before.createdAt
        ? {
            tone: "success",
            message: `${compaction.trigger === "auto" ? "Auto-compacted" : "Compacted"}: ${compaction.coveredMessageCount} messages are now a summary.`,
          }
        : {
            tone: "error",
            message:
              "Could not compact this chat. If the context fills up, the oldest messages are left out of requests.",
          },
    );
  }, [isCompacting, sessionId, compaction]);

  useEffect(() => {
    setResult(undefined);
  }, [sessionId]);

  useEffect(() => {
    if (result?.tone !== "success") {
      return;
    }
    const timer = setTimeout(() => setResult(undefined), 8000);
    return () => clearTimeout(timer);
  }, [result]);

  if (isCompacting) {
    return (
      <div role="status" className="compaction-notice" data-tone="info">
        <span>Compacting older messages into a summary...</span>
      </div>
    );
  }

  if (result) {
    return (
      <div role="status" className="compaction-notice" data-tone={result.tone}>
        <span>{result.message}</span>
        <button type="button" onClick={() => setResult(undefined)}>
          Dismiss
        </button>
      </div>
    );
  }

  if (remaining === undefined) {
    return null;
  }
  const level = remaining === 0 ? "next" : remaining <= 10 ? "10" : "20";
  const key = `${sessionId}:${level}`;
  if (dismissed === key) {
    return null;
  }
  return (
    <div
      role="status"
      className="compaction-notice"
      data-tone={level === "20" ? "info" : "warning"}
    >
      <span>
        {remaining === 0
          ? "Auto-compact runs before your next message."
          : `${remaining}% of context left until auto-compact.`}
      </span>
      {!isStreaming && (
        <button
          type="button"
          onClick={() => void compactConversation(historyLength - 1)}
        >
          Compact now
        </button>
      )}
      <button type="button" onClick={() => setDismissed(key)}>
        Dismiss
      </button>
    </div>
  );
}
