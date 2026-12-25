import {
  CheckIcon,
  ClockIcon,
  HandRaisedIcon,
  SparklesIcon,
  StopIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { unwrapResult } from "@reduxjs/toolkit";
import { NEW_SESSION_TITLE } from "@continuedev/shared/util/constants";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAppDispatch, useAppSelector } from "../redux/hooks";
import { RootState } from "../redux/store";
import { canStop, getRunStatus } from "../redux/sessionScope";
import {
  closeTaskTab,
  stopBackgroundRun,
} from "../redux/thunks/backgroundRuns";
import ConfirmationDialog from "./dialogs/ConfirmationDialog";
import { setDialogMessage, setShowDialog } from "../redux/slices/uiSlice";
import { resumeRun } from "../redux/thunks/resumeRun";
import { getChatTitleFromMessage, loadSession } from "../redux/thunks/session";

const STATUS_LABELS = {
  running: "Running",
  waiting: "Waiting",
  approval: "Needs approval",
  review: "Needs review",
  blocked: "Blocked",
  done: "Done",
};

const TITLE_CLASS =
  "min-w-0 flex-1 cursor-pointer truncate border-none bg-transparent px-0 py-1 text-left text-foreground hover:underline";
const ACTION_CLASS =
  "cursor-pointer border-none bg-transparent px-1 py-1 text-description hover:text-foreground";

function StatusIcon({ status }: { status: string }) {
  if (status === "running") {
    return (
      <SparklesIcon
        className="animate-pulse text-violet-500"
        aria-hidden="true"
      />
    );
  }
  if (status === "waiting") return <ClockIcon aria-hidden="true" />;
  if (status === "done") {
    return <CheckIcon className="text-success" aria-hidden="true" />;
  }
  return <HandRaisedIcon className="text-warning" aria-hidden="true" />;
}

/** Short tab title: 2 to 4 words, cap 24 chars, never JSON or tool syntax. */
export function shortTabTitle(raw: string | undefined): string {
  let text = (raw ?? "").trim();
  const titleMatch = text.match(/"title"\s*:\s*"([^"]+)"/);
  if (titleMatch) text = titleMatch[1];
  text = text
    .replace(/\{[^}]*\}/g, " ")
    .replace(
      /\b(delegate_write|delegate_research|tool_call|tasks|prompt)\b[:=]?/gi,
      " ",
    )
    .replace(/["'{}[\]\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "New chat";
  const words = text.split(" ").filter(Boolean).slice(0, 4);
  let short = words.join(" ");
  if (short.length > 24) short = short.slice(0, 24).trimEnd();
  return short || "New chat";
}

function sessionTitle(session: RootState["session"]) {
  return session.title === NEW_SESSION_TITLE && session.history.length > 0
    ? getChatTitleFromMessage(session.history[0].message)
    : session.title;
}

function statusLabel(session: RootState["session"]) {
  const status = getRunStatus(session);
  return status === "waiting"
    ? `Waiting for the ${session.queuedFor}`
    : STATUS_LABELS[status];
}

export function BackgroundRuns({
  onShowCurrent,
}: {
  onShowCurrent?: () => void;
}) {
  const dispatch = useAppDispatch();
  const current = useAppSelector((state) => state.session);
  const currentId = current.id;
  const order = useRef<string[]>([]);
  const sessions = Object.values(
    useAppSelector((state) => state.backgroundSessions),
  );
  const interrupted = useAppSelector(
    (state) => state.session.allSessionMetadata,
  ).filter(
    ({ running, sessionId }) =>
      running &&
      sessionId !== currentId &&
      !sessions.some(({ id }) => id === sessionId),
  );
  const [interruptedOpen, setInterruptedOpen] = useState(false);
  if (!onShowCurrent && !sessions.length && !interrupted.length) return null;
  const open = (sessionId: string) =>
    dispatch(loadSession({ sessionId, saveCurrentSession: true }));
  const resume = async (sessionId: string) => {
    unwrapResult(await open(sessionId));
    await dispatch(resumeRun());
  };
  const stopInterrupted = async (sessionId: string) => {
    unwrapResult(await open(sessionId));
    await dispatch(stopBackgroundRun(sessionId));
  };
  const requestClose = (task: {
    id: string;
    title: string;
    status?: string;
  }) => {
    if (task.status === "running" || task.status === "waiting") {
      dispatch(
        setDialogMessage(
          <ConfirmationDialog
            title="Close running task?"
            text={`"${task.title}" is still running. Stop it and close the tab, or keep it running in the background? Closing never deletes saved history.`}
            confirmText="Stop and close"
            onConfirm={() => void dispatch(closeTaskTab(task.id))}
          />,
        ),
      );
      dispatch(setShowDialog(true));
      return;
    }
    void dispatch(closeTaskTab(task.id));
  };

  if (onShowCurrent) {
    const tasks = [current, ...sessions].map((session) => {
      const isCurrent = session.id === currentId;
      return {
        id: session.id,
        title: sessionTitle(session),
        status: session.history.length ? getRunStatus(session) : undefined,
        label: session.history.length ? statusLabel(session) : "New",
        isCurrent,
        stoppable: !isCurrent && canStop(session),
        interrupted: false,
      };
    });
    tasks.push(
      ...interrupted.map(({ sessionId, title }) => ({
        id: sessionId,
        title,
        status: "blocked" as const,
        label: "Interrupted",
        isCurrent: false,
        stoppable: true,
        interrupted: true,
      })),
    );
    const ids = tasks.map((task) => task.id);
    order.current = [
      ...order.current.filter((id) => ids.includes(id)),
      ...ids.filter((id) => !order.current.includes(id)),
    ];
    tasks.sort(
      (a, b) => order.current.indexOf(a.id) - order.current.indexOf(b.id),
    );

    const normalTasks = tasks.filter((task) => !task.interrupted);
    const interruptedTasks = tasks.filter((task) => task.interrupted);
    const dotColor = (task: (typeof tasks)[number]) =>
      task.interrupted
        ? "#f59e0b"
        : task.status === "running" || task.isCurrent
          ? "#6366f1"
          : task.status === "done"
            ? "#22c55e"
            : task.status
              ? "#f59e0b"
              : "#9ca3af";
    return (
      <nav aria-label="Tasks" className="task-tabs" data-testid="task-tabs">
        {normalTasks.map((task) => (
          <span
            key={task.id}
            className={`task-tab${task.isCurrent ? "task-tab-active" : ""}`}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                requestClose(task);
              }
            }}
          >
            <button
              type="button"
              aria-pressed={task.isCurrent}
              aria-label={`${task.isCurrent ? "Show" : "Open"} ${task.title}, ${task.label}`}
              title={`${task.title}: ${task.label}`}
              onClick={() =>
                task.isCurrent ? onShowCurrent() : void open(task.id)
              }
            >
              <span
                aria-hidden="true"
                data-testid="tab-status-dot"
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 999,
                  flex: "none",
                  background: dotColor(task),
                }}
              />
              <span className="truncate">{shortTabTitle(task.title)}</span>
            </button>
            <button
              type="button"
              className="tab-close"
              aria-label={`Close ${task.title}`}
              title="Close tab"
              onClick={() => requestClose(task)}
            >
              <XMarkIcon aria-hidden="true" />
            </button>
          </span>
        ))}
        {interruptedTasks.length > 0 && (
          <span className="task-interrupted-group">
            <button
              type="button"
              aria-expanded={interruptedOpen}
              aria-haspopup="menu"
              data-testid="interrupted-group"
              onClick={() => setInterruptedOpen(!interruptedOpen)}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 999,
                  background: "#f59e0b",
                }}
              />
              {interruptedTasks.length} interrupted
              <span aria-hidden="true">{interruptedOpen ? "▴" : "▾"}</span>
            </button>
            {interruptedOpen &&
              createPortal(
                <span role="menu" className="task-interrupted-menu">
                  {interruptedTasks.map((task) => (
                    <span key={task.id} className="task-interrupted-item">
                      <button
                        type="button"
                        title={`${task.title}: Interrupted`}
                        aria-label={`Open ${task.title}, Interrupted`}
                        onClick={() => void open(task.id)}
                      >
                        <span className="truncate">
                          {shortTabTitle(task.title)}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label={`Resume ${task.title}`}
                        onClick={() => void resume(task.id)}
                      >
                        Resume
                      </button>
                      <button
                        type="button"
                        aria-label={`Stop ${task.title}`}
                        title="Stop"
                        onClick={() => void stopInterrupted(task.id)}
                      >
                        <StopIcon aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="tab-close"
                        aria-label={`Close ${task.title}`}
                        title="Close tab"
                        onClick={() => void stopInterrupted(task.id)}
                      >
                        <XMarkIcon aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </span>,
                document.body,
              )}
          </span>
        )}
      </nav>
    );
  }

  return (
    <ul
      aria-label="Other active chats"
      className="m-0 max-h-32 list-none overflow-y-auto border-0 border-b border-solid border-border px-3 py-1"
    >
      {sessions.map((session) => {
        const status = getRunStatus(session);
        const title = sessionTitle(session);
        const needsUser = ["approval", "review", "blocked"].includes(status);
        const label = statusLabel(session);
        return (
          <li key={session.id} className="flex items-center gap-2 text-xs">
            <button
              type="button"
              className={TITLE_CLASS}
              aria-label={`Open ${title}, ${label}`}
              title={title}
              onClick={() => void open(session.id)}
            >
              {title}
            </button>
            <span
              className={needsUser ? "text-warning" : "text-description"}
              title={
                status === "blocked"
                  ? (session.userNotices?.find(
                      (notice) => notice.level === "error",
                    )?.message ?? session.userNotice?.message)
                  : label
              }
            >
              {label}
            </span>
            {canStop(session) && (
              <button
                type="button"
                className={ACTION_CLASS}
                aria-label={`Stop ${title}`}
                onClick={() => void dispatch(stopBackgroundRun(session.id))}
              >
                Stop
              </button>
            )}
          </li>
        );
      })}
      {interrupted.map(({ sessionId, title }) => (
        <li key={sessionId} className="flex items-center gap-2 text-xs">
          <button
            type="button"
            className={TITLE_CLASS}
            aria-label={`Open ${title}, Interrupted`}
            title={title}
            onClick={() => void open(sessionId)}
          >
            {title}
          </button>
          <span className="text-warning">Interrupted</span>
          <button
            type="button"
            className={ACTION_CLASS}
            aria-label={`Resume ${title}`}
            onClick={() => void resume(sessionId)}
          >
            Resume
          </button>
          <button
            type="button"
            className={ACTION_CLASS}
            aria-label={`Stop ${title}`}
            onClick={() => void stopInterrupted(sessionId)}
          >
            Stop
          </button>
        </li>
      ))}
    </ul>
  );
}
