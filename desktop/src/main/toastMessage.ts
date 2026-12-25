import type { DesktopNotice } from "@continuedev/shared/protocol/ideWebview";

export interface ToastMessage {
  level: "error" | "warning" | "info";
  message: string;
  buttons: string[];
  details?: string;
  noticeId?: string;
  /** Structured gentle-card fields from the engine, when provided. */
  notice?: Partial<DesktopNotice>;
}

/**
 * Engine-originated showToast requests carry [type, message, ...buttons].
 * The same messageType also carries reply envelopes back to the GUI
 * ({ done, status, content }), for example when the GUI itself asked for
 * a toast and the engine answered the original request. Those replies are
 * not arrays and must never be destructured as a toast request: doing so
 * crashed the Electron main process with "not iterable".
 *
 * A trailing object may carry { detail } and structured notice fields
 * (title, meta, dedupeKey) so callers like MCP workspace trust can
 * render the approved gentle card instead of a native dialog.
 */
export function parseToastMessage(data: unknown): ToastMessage | undefined {
  if (!Array.isArray(data)) return undefined;
  const [type, message, ...rest] = data as [unknown, unknown, ...unknown[]];
  const extra = rest.find(
    (item) => item && typeof item === "object" && !Array.isArray(item),
  ) as
    | {
        detail?: unknown;
        noticeId?: unknown;
        notice?: Partial<DesktopNotice>;
      }
    | undefined;
  const detail = extra?.detail;
  return {
    level: type === "error" || type === "warning" ? type : "info",
    message: typeof message === "string" ? message : String(message ?? ""),
    buttons: rest.filter((item) => typeof item === "string"),
    details: typeof detail === "string" ? detail : undefined,
    noticeId: typeof extra?.noticeId === "string" ? extra.noticeId : undefined,
    notice:
      extra?.notice && typeof extra.notice === "object"
        ? extra.notice
        : undefined,
  };
}
