import { ChatHistoryItem, ToolCallState } from "@continuedev/shared";
import { HandRaisedIcon, SparklesIcon } from "@heroicons/react/24/outline";
import { StopIcon } from "@heroicons/react/24/solid";
import { useEffect, useState } from "react";
import { useAppSelector } from "../redux/hooks";
import { requestStop } from "../util/followUpQueue";

const activeStatuses: ToolCallState["status"][] = [
  "generating",
  "generated",
  "calling",
];

export function describeActivity(
  history: ChatHistoryItem[],
  toolTitles: Map<string, string>,
) {
  const turnStart = history.findLastIndex(
    (item) => item.message.role === "user",
  );
  const turn = history.slice(turnStart + 1);
  const toolCalls = turn.flatMap((item) => item.toolCallStates ?? []);
  const finished = toolCalls.filter((call) => call.status === "done").length;
  const total = toolCalls.length;
  const active = toolCalls.findLast((call) =>
    activeStatuses.includes(call.status),
  );
  const last = turn[turn.length - 1];

  if (active) {
    const name = active.toolCall.function?.name ?? "tool";
    const title = toolTitles.get(name) ?? name.replaceAll("_", " ");
    if (active.status === "generated") {
      return {
        label: `Waiting for your approval: ${title}`,
        finished,
        total,
        needsUser: true,
      };
    }
    const arg =
      typeof active.parsedArgs?.command === "string"
        ? active.parsedArgs.command
        : typeof active.parsedArgs?.query === "string"
          ? active.parsedArgs.query
          : typeof active.parsedArgs?.filepath === "string"
            ? active.parsedArgs.filepath
            : "";
    const what = arg || title.toLowerCase();
    return {
      label:
        active.status === "calling" ? `running ${what}` : `preparing ${what}`,
      finished,
      total,
      needsUser: false,
    };
  }
  if (!last || last.isGatheringContext) {
    return { label: "Gathering context", finished, total, needsUser: false };
  }
  if (last.message.role === "thinking") {
    return { label: "Thinking", finished, total, needsUser: false };
  }
  return { label: "Writing", finished, total, needsUser: false };
}

function formatElapsed(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function AgentActivityBar({
  waitingForModel,
  onCancelWaiting,
}: {
  waitingForModel: boolean;
  onCancelWaiting?: () => void;
}) {
  const isStreaming = useAppSelector((state) => state.session.isStreaming);
  const queuedFor = useAppSelector((state) => state.session.queuedFor);
  const history = useAppSelector((state) => state.session.history);
  const tools = useAppSelector((state) => state.config.config.tools);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());

  const hasActiveTool = history.some((item) =>
    item.toolCallStates?.some((call) => activeStatuses.includes(call.status)),
  );
  const active = isStreaming || hasActiveTool;

  useEffect(() => {
    setStartedAt((prev) => (active ? (prev ?? Date.now()) : null));
  }, [active]);

  useEffect(() => {
    if (!startedAt) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  if (waitingForModel) {
    return (
      <div className="agent-activity-bar" data-testid="agent-activity-bar">
        <span className="agent-activity-pulse" />
        <span className="agent-activity-label">
          Waiting for a model, your message will be sent when one is ready
        </span>
        <button type="button" onClick={onCancelWaiting}>
          Cancel
        </button>
      </div>
    );
  }

  if (!active || !startedAt) {
    // Reserve the status row while idle so the composer below never shifts
    // when a run starts and Stop appears here.
    return (
      <div
        className="agent-activity-bar agent-activity-reserved"
        aria-hidden="true"
      />
    );
  }

  const toolTitles = new Map(
    tools.map((tool) => [
      tool.function.name,
      tool.displayTitle ?? tool.function.name,
    ]),
  );
  const activity = describeActivity(history, toolTitles);
  const { finished, total, needsUser } = activity;
  const label = queuedFor ? `Waiting for the ${queuedFor}` : activity.label;
  const step = Math.min(finished + 1, total);
  const progress = total > 0 ? Math.round((finished / total) * 100) : 0;

  return (
    <div
      className={
        needsUser ? "agent-activity-bar needs-user" : "agent-activity-bar"
      }
      data-testid="agent-activity-bar"
    >
      {needsUser ? (
        <HandRaisedIcon
          className="h-4 w-4 shrink-0 text-amber-500"
          aria-hidden="true"
        />
      ) : (
        <SparklesIcon
          className="h-4 w-4 shrink-0 animate-pulse text-violet-500"
          aria-hidden="true"
        />
      )}
      <span
        className="agent-activity-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={finished}
        aria-label={label}
      >
        <span
          className="agent-activity-fill"
          style={{ width: `${progress}%` }}
        />
      </span>
      <span className="agent-activity-label">
        {total > 0 ? `Step ${step} of ${total} · ${label}` : label}
      </span>
      <span className="agent-activity-meta">
        {formatElapsed(Math.max(0, now - startedAt))}
      </span>
      <button
        type="button"
        aria-label="Stop"
        data-testid="stop-input-button"
        onClick={() => requestStop()}
        className="agent-activity-stop"
      >
        <StopIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="leading-none">Stop</span>
      </button>
    </div>
  );
}
