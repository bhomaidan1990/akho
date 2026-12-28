export interface McpNotice {
  level: "success" | "warning" | "error" | "info" | "action";
  title?: string;
  message: string;
  details?: string;
  progress?: number | null;
  dedupeKey: string;
  autoDismissMs?: number;
  actions?: { id: string; label: string; style?: string; href?: string }[];
}

/** Same timing as chat UserNotice: success and info auto-dismiss
 * after 6s unless autoDismissMs says otherwise or actions wait. */
export function mcpNoticeAutoDismissMs(notice: McpNotice): number {
  if (notice.autoDismissMs !== undefined) return notice.autoDismissMs;
  if (notice.actions?.length) return 0;
  return notice.level === "success" || notice.level === "info" ? 6000 : 0;
}

/** One card per server, evolving in place, max 3 visible. */
export class McpNoticeStore {
  private notices: McpNotice[] = [];
  upsert(notice: McpNotice) {
    const index = this.notices.findIndex(
      (item) => item.dedupeKey === notice.dedupeKey,
    );
    if (index >= 0) this.notices[index] = notice;
    else this.notices.push(notice);
  }
  remove(dedupeKey: string) {
    this.notices = this.notices.filter((item) => item.dedupeKey !== dedupeKey);
  }
  clear() {
    this.notices = [];
  }
  visible(): McpNotice[] {
    return this.notices.slice(0, 3);
  }
}
