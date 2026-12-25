import assert from "node:assert/strict";
import test from "node:test";
import { parseToastMessage } from "../src/main/toastMessage.ts";

test("reply envelopes are not toast requests and do not throw", () => {
  // Regression: GUI-originated showToast answered by the engine comes back
  // to main as { done, status, content }; destructuring it crashed main.
  assert.equal(
    parseToastMessage({ done: true, status: "success", content: undefined }),
    undefined,
  );
  assert.equal(parseToastMessage("Allow"), undefined);
  assert.equal(parseToastMessage(undefined), undefined);
  assert.equal(parseToastMessage(null), undefined);
});

test("toast request without buttons", () => {
  assert.deepEqual(parseToastMessage(["error", "boom"]), {
    level: "error",
    message: "boom",
    buttons: [],
    details: undefined,
    noticeId: undefined,
    notice: undefined,
  });
  assert.deepEqual(
    parseToastMessage(["warning", "careful", { detail: "why" }]),
    {
      level: "warning",
      message: "careful",
      buttons: [],
      details: "why",
      noticeId: undefined,
      notice: undefined,
    },
  );
});

test("toast request with buttons keeps only string buttons", () => {
  assert.deepEqual(parseToastMessage(["info", "pick", "Allow", 3, "Deny"]), {
    level: "info",
    message: "pick",
    buttons: ["Allow", "Deny"],
    details: undefined,
    noticeId: undefined,
    notice: undefined,
  });
});

test("toast notice id passes through for acknowledgement", () => {
  assert.equal(
    parseToastMessage(["info", "recovered", { noticeId: "event-1" }])?.noticeId,
    "event-1",
  );
});

test("structured notice fields survive for gentle MCP trust cards", () => {
  const parsed = parseToastMessage([
    "warning",
    "This workspace defines github. It has not started yet.",
    "Trust and start",
    "Not now",
    {
      detail: "Source: /tmp/ws/.continue/mcpServers/github.json",
      notice: {
        title: "Start GitHub MCP?",
        meta: "api.githubcopilot.com - Remote server",
        dedupeKey: "mcp-trust:github",
      },
    },
  ]);
  assert.equal(parsed?.notice?.title, "Start GitHub MCP?");
  assert.equal(parsed?.notice?.dedupeKey, "mcp-trust:github");
  assert.deepEqual(parsed?.buttons, ["Trust and start", "Not now"]);
});
