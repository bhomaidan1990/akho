import assert from "node:assert/strict";
import { test } from "node:test";
import { sshStatusDetail, sshToggleLabel } from "./sshStatus.ts";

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
