import assert from "node:assert/strict";
import { test } from "node:test";
import {
  sshApprovalNotice,
  sshStatusDetail,
  sshToggleLabel,
} from "./sshStatus.ts";

test("failed SSH auth shows the message and returns the Connect button", () => {
  const status = {
    state: "failed" as const,
    detail:
      "SSH authentication required for GPU box. Approve the Tailscale authentication/check request, then click Connect again.",
  };
  assert.match(sshStatusDetail(status), /authentication required/);
  assert.equal(sshToggleLabel(status), "Connect");
  assert.equal(
    sshToggleLabel({ state: "connecting", detail: "Connecting..." }),
    "Disconnect",
  );
});

test("auth approval notice carries validated Approve action, dedupes per machine", () => {
  const status = {
    state: "connecting" as const,
    detail: "Waiting for Tailscale authentication approval for GPU box.",
    authRequired: true,
    approvalUrl: "https://login.tailscale.com/a/abc123",
  };
  const notice = sshApprovalNotice("gpu-1", "GPU box", status);
  assert.equal(notice?.dedupeKey, "ssh-approval:gpu-1");
  assert.match(notice?.title ?? "", /GPU box/);
  assert.deepEqual(notice?.actions, [
    {
      id: "ssh-approve:gpu-1",
      label: "Approve",
      style: "primary",
      href: "https://login.tailscale.com/a/abc123",
    },
  ]);
  assert.equal(
    sshApprovalNotice("gpu-1", "GPU box", status)?.dedupeKey,
    notice?.dedupeKey,
  );
});

test("invalid approval URL falls back to text-only notice, resolved clears", () => {
  const bad = sshApprovalNotice("gpu-1", "GPU box", {
    state: "failed",
    detail: "SSH authentication required for GPU box. Click Connect again.",
    authRequired: true,
    approvalUrl: "https://example.invalid/a/abc123",
  });
  assert.equal(bad?.actions, undefined);
  assert.doesNotMatch(bad?.message ?? "", /example\.invalid/);
  assert.equal(
    sshApprovalNotice("gpu-1", "GPU box", {
      state: "connected",
      detail: "Connected",
    }),
    null,
  );
  assert.equal(
    sshToggleLabel({ state: "failed", detail: "timed out" }),
    "Connect",
  );
});
