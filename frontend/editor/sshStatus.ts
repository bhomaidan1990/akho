import type { SshStatus } from "@continuedev/shared/editor";

export function sshToggleLabel(status?: SshStatus): "Connect" | "Disconnect" {
  return status && status.state !== "failed" ? "Disconnect" : "Connect";
}

export function sshStatusDetail(status?: SshStatus): string {
  return status?.detail ?? "Disconnected";
}
