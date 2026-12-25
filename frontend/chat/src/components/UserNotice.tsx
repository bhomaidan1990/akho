import { useContext, useEffect, useRef, useState } from "react";
import type { DesktopNotice } from "@continuedev/shared/protocol/ideWebview";
import { IdeMessengerContext } from "../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../redux/hooks";
import { dismissUserNotice, setUserNotice } from "../redux/slices/sessionSlice";
import { startPlanImplementation } from "../redux/thunks/startPlanImplementation";
import { acknowledgeNotice, isNoticeAcknowledged } from "../util/noticeAck";

type Notice = DesktopNotice & { id: string; repeatCount?: number };

const ICONS: Record<Notice["level"], string> = {
  success: "✓",
  warning: "!",
  action: "!",
  error: "×",
  info: "i",
};

const ICON_CLASSES: Record<Notice["level"], string> = {
  success: "bg-green-500/15 text-green-700 dark:text-green-300",
  warning: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  action: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  error: "bg-red-500/15 text-red-700 dark:text-red-300",
  info: "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300",
};

function NoticeCard({ notice }: { notice: Notice }) {
  const dispatch = useAppDispatch();
  const ideMessenger = useContext(IdeMessengerContext);
  const [showDetails, setShowDetails] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  const reply = (actionId: string) => {
    acknowledgeNotice(notice.id);
    ideMessenger?.post("desktop/noticeAction", {
      noticeId: notice.id,
      actionId,
    });
    dispatch(dismissUserNotice(notice.id));
  };

  useEffect(() => {
    const auto =
      notice.autoDismissMs ??
      (!notice.actions?.length &&
      (notice.level === "success" || notice.level === "info")
        ? 6000
        : undefined);
    if (!auto || auto <= 0) return;
    const timer = setTimeout(() => {
      // Informational message-box cards can carry an OK action. A local
      // dismissal alone would leave the main-process promise unresolved.
      if (notice.actions?.length) {
        ideMessenger?.post("desktop/noticeAction", {
          noticeId: notice.id,
          actionId: "dismiss",
        });
      }
      acknowledgeNotice(notice.id);
      dispatch(dismissUserNotice(notice.id));
    }, auto);
    return () => clearTimeout(timer);
  }, [
    dispatch,
    ideMessenger,
    notice.actions?.length,
    notice.autoDismissMs,
    notice.id,
    notice.level,
  ]);

  const onAction = (actionId: string) => {
    if (actionId.startsWith("mcp-retry:")) {
      const id = actionId.slice("mcp-retry:".length);
      void ideMessenger?.request("mcp/reloadServer", { id });
      dispatch(dismissUserNotice(notice.id));
      return;
    }
    reply(actionId);
  };

  const showLogs = () => {
    const open = (window as { desktopShowLogs?: () => Promise<void> })
      .desktopShowLogs;
    if (open) void open();
  };

  return (
    <div
      data-testid="user-notice"
      role={notice.level === "action" ? "alertdialog" : "status"}
      aria-live={notice.level === "action" ? "assertive" : "polite"}
      aria-label={notice.title ?? notice.message}
      className="bg-vsc-input-background/95 pointer-events-auto w-[320px] max-w-[calc(100vw-32px)] rounded-xl border border-solid border-border p-3 text-foreground shadow-lg"
    >
      <div className="flex items-start gap-2.5">
        <span
          aria-hidden="true"
          className={`grid h-6 w-6 shrink-0 place-items-center rounded-full text-[11px] font-bold ${ICON_CLASSES[notice.level]}`}
        >
          {ICONS[notice.level]}
        </span>
        <div className="min-w-0 flex-1">
          {notice.title && (
            <p className="m-0 text-[13px] font-semibold leading-tight">
              {notice.title}
              {notice.repeatCount && notice.repeatCount > 1
                ? ` (${notice.repeatCount})`
                : ""}
            </p>
          )}
          <p className="m-0 mt-0.5 text-xs leading-snug opacity-80 [overflow-wrap:anywhere]">
            {notice.message}
          </p>
          {notice.meta && (
            <p className="m-0 mt-1.5 truncate text-[11px] opacity-60">
              {notice.meta}
            </p>
          )}
        </div>
        <button
          type="button"
          aria-label="Dismiss"
          className="cursor-pointer border-0 bg-transparent text-base leading-none opacity-60 hover:opacity-100"
          onClick={() => reply("dismiss")}
        >
          ×
        </button>
      </div>

      {notice.progress !== undefined && (
        <div
          className="bg-border/60 mt-2.5 h-[3px] overflow-hidden rounded-full"
          role="progressbar"
          aria-label="Connection progress"
        >
          <div
            className="h-full rounded-full bg-green-500 transition-all duration-500"
            style={
              notice.progress === null
                ? {
                    width: "45%",
                    animation:
                      "notice-progress 1.4s ease-in-out infinite alternate",
                  }
                : { width: `${Math.round(notice.progress * 100)}%` }
            }
          />
        </div>
      )}

      {showDetails && notice.details && (
        <code className="mt-2 block max-h-32 overflow-y-auto whitespace-pre-wrap font-mono text-xs opacity-80">
          {notice.details}
        </code>
      )}

      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
        {notice.details && (
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent px-1 py-1 text-xs opacity-70 hover:underline"
            onClick={() => setShowDetails((value) => !value)}
          >
            {showDetails ? "Hide details" : "Details"}
          </button>
        )}
        {notice.level === "error" && (
          <>
            <button
              type="button"
              className="cursor-pointer border-0 bg-transparent px-1 py-1 text-xs opacity-70 hover:underline"
              onClick={async () => {
                try {
                  if (!navigator.clipboard?.writeText) {
                    throw new Error("Clipboard unavailable");
                  }
                  await navigator.clipboard.writeText(
                    [notice.title, notice.message, notice.details]
                      .filter(Boolean)
                      .join("\n\n"),
                  );
                  setCopyFailed(false);
                } catch {
                  setCopyFailed(true);
                }
              }}
            >
              {copyFailed ? "Copy failed" : "Copy details"}
            </button>
            <button
              type="button"
              className="hover:bg-foreground/5 cursor-pointer rounded-md border border-solid border-border bg-transparent px-2 py-1 text-xs"
              onClick={showLogs}
            >
              View logs
            </button>
          </>
        )}
        {notice.actions?.map((action) => (
          <button
            key={action.id}
            type="button"
            className={
              action.style === "primary"
                ? "cursor-pointer rounded-md border border-solid border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1 text-xs font-medium text-indigo-600 hover:bg-indigo-500/25 dark:text-indigo-300"
                : action.style === "ghost"
                  ? "cursor-pointer border-0 bg-transparent px-1 py-1 text-xs opacity-70 hover:underline"
                  : "hover:bg-foreground/5 cursor-pointer rounded-md border border-solid border-border bg-transparent px-[11px] py-[7px] text-xs"
            }
            onClick={() => onAction(action.id)}
          >
            {action.label}
          </button>
        ))}
        {!notice.actions?.length && notice.level !== "error" && (
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent px-1 py-1 text-xs opacity-70 hover:underline"
            onClick={() => reply("dismiss")}
          >
            Dismiss
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Gentle in-app notifications: inside Continue only, centered above the composer,
 * stacked, non-modal, chat stays usable. Warning, error, and success
 * are distinct by icon, color, wording, and actions.
 */
export default function UserNotice() {
  const allNotices = useAppSelector((state) => state.session.userNotices);
  const notices = allNotices?.filter(
    (notice) => !isNoticeAcknowledged(notice.id),
  );
  if (!notices?.length) return <SingularUserNotice />;
  const rank = (level: Notice["level"]) =>
    level === "action"
      ? 0
      : level === "error"
        ? 1
        : level === "warning"
          ? 2
          : 3;
  const visible = [...notices]
    .sort((a, b) => rank(a.level) - rank(b.level))
    .slice(0, 3);
  return (
    <>
      <SingularUserNotice />
      <div className="pointer-events-none fixed bottom-[132px] left-1/2 z-[1000] flex w-[min(420px,calc(100vw-32px))] -translate-x-1/2 flex-col items-stretch gap-2.5">
        <style>
          {`@keyframes notice-progress { from { margin-left: 0; } to { margin-left: 55%; } }`}
        </style>
        {visible.map((notice) => (
          <NoticeCard key={notice.id} notice={notice} />
        ))}
      </div>
    </>
  );
}

/**
 * Calm, visible notice for recoverable failures. Not a red alarm, and
 * never silent: plain message first, raw details collapsed, Logs entry
 * named so the user can open the full log from the left rail.
 */
function SingularUserNotice() {
  const dispatch = useAppDispatch();
  const ideMessenger = useContext(IdeMessengerContext);
  const notice = useAppSelector((state) => state.session.userNotice);
  const planPath = useAppSelector((state) => state.session.plan?.markdownPath);
  const [hovered, setHovered] = useState(false);
  const dismissTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const isPlanSuccess = notice?.kind === "plan-success";
  const autoDismiss = isPlanSuccess || notice?.level === "info";
  const dismiss = () => {
    acknowledgeNotice(notice?.id);
    dispatch(setUserNotice(undefined));
  };
  useEffect(() => {
    if (notice?.id && isNoticeAcknowledged(notice.id)) {
      dispatch(setUserNotice(undefined));
      return;
    }
    if (!autoDismiss || hovered) return;
    dismissTimer.current = setTimeout(() => {
      acknowledgeNotice(notice?.id);
      dispatch(setUserNotice(undefined));
    }, 6000);
    return () => clearTimeout(dismissTimer.current);
  }, [autoDismiss, hovered, dispatch, notice]);
  if (!notice?.kind) {
    return null;
  }
  if (notice.kind === "plan-success" || notice.kind === "plan-failure") {
    const success = notice.kind === "plan-success";
    const total = notice.progressTotal ?? 0;
    const done = notice.progressDone ?? 0;
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    return (
      <div
        data-testid="plan-notice-card"
        role="status"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        className={`relative m-2 flex flex-col gap-1.5 rounded-xl border border-solid p-3.5 ${
          success
            ? "border-green-500/40 bg-green-500/10"
            : "border-warning/50 bg-warning/10"
        }`}
      >
        <button
          type="button"
          aria-label="Dismiss plan notice"
          className="absolute right-2 top-2 cursor-pointer text-xs opacity-60 hover:opacity-100"
          onClick={dismiss}
        >
          {"\u00d7"}
        </button>
        <div className="flex items-center gap-2 pr-5">
          <span
            aria-hidden
            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-white ${
              success ? "bg-green-500" : "bg-warning"
            }`}
          >
            {success ? "\u2713" : "!"}
          </span>
          <p className="m-0 text-sm font-semibold">{notice.title}</p>
        </div>
        <p className="m-0 text-xs opacity-80 [overflow-wrap:anywhere]">
          {notice.message}
          {notice.details ? ` ${notice.details}` : ""}
        </p>
        <div className="h-[3px] w-full overflow-hidden rounded-full bg-black/10 dark:bg-white/10">
          <div
            data-testid="plan-notice-progress"
            className="h-full rounded-full bg-gradient-to-r from-indigo-400 to-green-500"
            style={{ width: `${pct}%` }}
          />
        </div>
        <div className="flex flex-row items-center gap-4">
          {planPath && (
            <button
              type="button"
              className="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-indigo-500 shadow-none hover:underline focus:outline-none focus:ring-1 focus:ring-indigo-400"
              onClick={() =>
                ideMessenger.post("showFile", { filepath: planPath })
              }
            >
              Open PLAN.md
            </button>
          )}
          {!success && (
            <button
              type="button"
              className="h-6 cursor-pointer rounded-md border border-solid border-indigo-500/40 bg-indigo-500/15 px-2.5 text-xs font-medium text-indigo-600 shadow-none hover:bg-indigo-500/25 focus:outline-none focus:ring-1 focus:ring-indigo-400 dark:text-indigo-300"
              onClick={() => {
                dispatch(setUserNotice(undefined));
                void dispatch(startPlanImplementation());
              }}
            >
              Resume
            </button>
          )}
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent p-0 text-xs shadow-none hover:underline focus:outline-none focus:ring-1 focus:ring-indigo-400"
            onClick={() => {
              const showLogs = (
                window as { desktopShowLogs?: () => Promise<void> }
              ).desktopShowLogs;
              if (showLogs) void showLogs();
            }}
          >
            View logs
          </button>
        </div>
      </div>
    );
  }
  return null;
}
