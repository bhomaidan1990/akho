import { randomUUID } from "node:crypto";
import type { DesktopNotice } from "@continuedev/shared/protocol/ideWebview";

/**
 * Owns gentle in-app notification cards for the desktop shell.
 *
 * This replaces native Electron message and error boxes in normal app
 * use. Cards render inside Continue only, never steal focus, and never
 * block chat. A pending action card resolves exactly once: the clicked
 * action, or the safe action on dismiss, timeout, abort, renderer
 * reload loss, or window close. Dangerous actions therefore stay
 * paused until the user explicitly chooses them in the app.
 */
export type NoticeSender = (notice: DesktopNotice, scope?: string) => boolean;

interface PendingNotice {
  notice: DesktopNotice;
  safeActionId: string;
  resolve: (actionId: string) => void;
  promise: Promise<string>;
  timer?: NodeJS.Timeout;
  onAbort?: () => void;
  signal?: AbortSignal;
  sent: boolean;
  scope?: string;
}

export class NoticeManager {
  private readonly defaultTimeoutMs: number;

  constructor(defaultTimeoutMs = 120_000) {
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  private pending = new Map<string, PendingNotice>();
  private queued: DesktopNotice[] = [];
  private sender: NoticeSender | undefined;

  /** Attach the renderer sender; queued and pending cards flush. */
  setSender(sender: NoticeSender | undefined) {
    this.sender = sender;
    if (!sender) return;
    const queued = this.queued;
    this.queued = [];
    for (const notice of queued) {
      if (!sender(notice)) this.queued.push(notice);
    }
    for (const entry of this.pending.values()) {
      if (!entry.sent && sender(entry.notice, entry.scope)) entry.sent = true;
    }
  }

  /** Fire and forget card: success, info, warning, or error. */
  notify(notice: DesktopNotice): string {
    const withId = { ...notice, id: notice.id ?? randomUUID() };
    if (!this.sender || !this.sender(withId)) {
      // No chat view yet (for example a menu action before a folder
      // opens): keep the card and show it in the first window.
      this.queued = this.queued.filter(
        (item) => !withId.dedupeKey || item.dedupeKey !== withId.dedupeKey,
      );
      this.queued.push(withId);
      if (this.queued.length > 20) this.queued.shift();
    }
    return withId.id;
  }

  /**
   * Action card. Resolves with the chosen action id, or safeActionId
   * on dismiss, timeout, or abort. Same dedupeKey returns the same
   * pending decision instead of stacking duplicate approvals.
   */
  ask(
    notice: DesktopNotice,
    options: {
      safeActionId: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      /** Workspace scope; closing/reloading that workspace settles safely. */
      scope?: string;
    },
  ): Promise<string> {
    if (notice.dedupeKey) {
      for (const entry of this.pending.values()) {
        if (
          entry.notice.dedupeKey === notice.dedupeKey &&
          entry.scope === options.scope
        ) {
          return entry.promise;
        }
      }
    }
    const id = notice.id ?? randomUUID();
    let resolveFn: (actionId: string) => void = () => undefined;
    const promise = new Promise<string>((resolve) => {
      resolveFn = resolve;
    });
    const entry: PendingNotice = {
      notice: { ...notice, id },
      safeActionId: options.safeActionId,
      resolve: resolveFn,
      promise,
      signal: options.signal,
      scope: options.scope,
      sent: false,
    };
    this.pending.set(id, entry);
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      entry.timer = setTimeout(
        () => this.settle(id, options.safeActionId),
        timeoutMs,
      );
      entry.timer.unref?.();
    }
    if (options.signal) {
      if (options.signal.aborted) {
        this.settle(id, options.safeActionId);
        return promise;
      }
      entry.onAbort = () => this.settle(id, options.safeActionId);
      options.signal.addEventListener("abort", entry.onAbort, {
        once: true,
      });
    }
    if (this.sender && this.sender(entry.notice, entry.scope))
      entry.sent = true;
    return promise;
  }

  /** Renderer reply. Unknown ids are ignored, never auto-approved. */
  resolve(noticeId: string, actionId: string): boolean {
    const entry = this.pending.get(noticeId);
    if (!entry) return false;
    const known =
      actionId === "dismiss" ||
      entry.notice.actions?.some((action) => action.id === actionId);
    if (!known) return false;
    this.settle(
      noticeId,
      actionId === "dismiss" ? entry.safeActionId : actionId,
    );
    return true;
  }

  /** Renderer reloaded: replay global and active-workspace cards only. */
  resendPending(scope?: string) {
    if (!this.sender) return;
    for (const entry of this.pending.values()) {
      if (entry.scope !== undefined && entry.scope !== scope) continue;
      entry.sent = this.sender(entry.notice, entry.scope);
    }
    const queued = this.queued;
    this.queued = [];
    for (const notice of queued) {
      if (!this.sender(notice)) this.queued.push(notice);
    }
  }

  /** A workspace closed or reloaded: only its pending decisions fall back to safe. */
  settleScopeSafe(scope: string) {
    for (const [id, entry] of Array.from(this.pending.entries())) {
      if (entry.scope === scope) this.settle(id, entry.safeActionId);
    }
  }

  /** Window closing: every pending decision falls back to safe. */
  settleAllSafe() {
    for (const id of Array.from(this.pending.keys())) {
      const entry = this.pending.get(id);
      if (entry) this.settle(id, entry.safeActionId);
    }
    this.queued = [];
  }

  get pendingCount() {
    return this.pending.size;
  }

  private settle(id: string, actionId: string) {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    // Tell the renderer to drop the card if it is still visible.
    this.sender?.(
      {
        id,
        level: "info",
        message: "",
        dedupeKey: `dismiss:${id}`,
        autoDismissMs: 0,
      },
      entry.scope,
    );
    entry.resolve(actionId);
  }
}
