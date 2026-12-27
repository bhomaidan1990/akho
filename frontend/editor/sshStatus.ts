import type { SshStatus } from "@continuedev/shared/editor";
import type { McpNotice } from "./mcpNotices";

export function sshToggleLabel(status?: SshStatus): "Connect" | "Disconnect" {
  return status && status.state !== "failed" ? "Disconnect" : "Connect";
}

export function sshStatusDetail(status?: SshStatus): string {
  return status?.detail ?? "Disconnected";
}

/** Defense in depth: the editor re-validates before rendering a link. */
function validatedApprovalUrl(url?: string): string | undefined {
  if (!url || !URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  return parsed.protocol === "https:" &&
    parsed.hostname === "login.tailscale.com" &&
    parsed.pathname.startsWith("/a/") &&
    parsed.pathname.length > 3
    ? parsed.href
    : undefined;
}

/**
 * Prominent approval notice for one machine, deduped by provider id
 * so one attempt never stacks cards. Null once auth resolves.
 * Invalid or missing URL falls back to a text-only notice.
 */
export function sshApprovalNotice(
  providerId: string,
  label: string,
  status?: SshStatus,
): McpNotice | null {
  if (!status?.authRequired) return null;
  const href = validatedApprovalUrl(status.approvalUrl);
  return {
    level: "warning",
    title: `Approve SSH access to ${label}`,
    message: status.detail,
    dedupeKey: `ssh-approval:${providerId}`,
    autoDismissMs: 0,
    actions: href
      ? [
          {
            id: `ssh-approve:${providerId}`,
            label: "Approve",
            style: "primary",
            href,
          },
        ]
      : undefined,
  };
}
