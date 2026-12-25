import assert from "node:assert/strict";
import test from "node:test";
import { NoticeManager } from "../src/main/noticeManager.ts";

const card = {
  level: "action" as const,
  title: "Start GitHub MCP?",
  message: "This workspace defines github. It has not started yet.",
  actions: [
    { id: "not-now", label: "Not now" },
    { id: "trust", label: "Trust and start", style: "primary" as const },
  ],
};

test("explicit in-app action resolves the pending decision", async () => {
  const manager = new NoticeManager();
  const sent: unknown[] = [];
  manager.setSender((notice) => (sent.push(notice), true));
  const answer = manager.ask(card, { safeActionId: "not-now" });
  const id = (sent[0] as { id: string }).id;
  assert.equal(manager.resolve(id, "trust"), true);
  assert.equal(await answer, "trust");
  assert.equal(manager.pendingCount, 0);
});

test("dismiss, timeout, abort and unknown actions never auto-approve", async () => {
  const manager = new NoticeManager();
  const sent: { id?: string }[] = [];
  manager.setSender((notice) => (sent.push(notice), true));
  const dismissed = manager.ask(card, { safeActionId: "not-now" });
  assert.equal(manager.resolve(sent[0].id!, "bogus"), false);
  assert.equal(manager.resolve(sent[0].id!, "dismiss"), true);
  assert.equal(await dismissed, "not-now");

  const timed = manager.ask(card, { safeActionId: "not-now", timeoutMs: 5 });
  assert.equal(await timed, "not-now");

  const controller = new AbortController();
  const aborted = manager.ask(card, {
    safeActionId: "not-now",
    signal: controller.signal,
  });
  controller.abort();
  assert.equal(await aborted, "not-now");
});

test("same dedupe key shares one pending approval, queue flushes later", async () => {
  const manager = new NoticeManager();
  const first = manager.ask(
    { ...card, dedupeKey: "mcp-trust:github" },
    { safeActionId: "not-now" },
  );
  const second = manager.ask(
    { ...card, dedupeKey: "mcp-trust:github" },
    { safeActionId: "not-now" },
  );
  assert.equal(first, second);
  manager.notify({ level: "success", message: "GitHub MCP connected" });
  const sent: { title?: string; message: string }[] = [];
  manager.setSender((notice) => (sent.push(notice), true));
  assert.equal(sent.length, 2);
  manager.settleAllSafe();
  assert.equal(await first, "not-now");
});

test("sends and removes a workspace-scoped approval in its owning view", async () => {
  const manager = new NoticeManager();
  const delivered: { id?: string; message: string }[] = [];
  const scopes: (string | undefined)[] = [];
  manager.setSender((notice, scope) => {
    delivered.push(notice);
    scopes.push(scope);
    return true;
  });

  const answer = manager.ask(card, {
    safeActionId: "not-now",
    scope: "workspace-a",
  });
  const id = delivered[0].id;
  manager.settleScopeSafe("workspace-a");

  assert.equal(await answer, "not-now");
  assert.deepEqual(scopes, ["workspace-a", "workspace-a"]);
  assert.equal(delivered[1].id, id);
  assert.equal(delivered[1].message, "");
});

test("default timeout and workspace teardown resolve only their own decisions safely", async () => {
  const manager = new NoticeManager(5);
  const first = manager.ask(
    { ...card, dedupeKey: "same-prompt" },
    { safeActionId: "not-now", scope: "workspace-a" },
  );
  const second = manager.ask(
    { ...card, dedupeKey: "same-prompt" },
    { safeActionId: "not-now", scope: "workspace-b" },
  );
  assert.notEqual(first, second);

  manager.settleScopeSafe("workspace-a");
  assert.equal(await first, "not-now");
  assert.equal(manager.pendingCount, 1);

  // The default timeout also resolves to the safe action.
  assert.equal(await second, "not-now");
  assert.equal(manager.pendingCount, 0);
});

test("resending pending notices is limited to the active workspace and global prompts", async () => {
  const manager = new NoticeManager();
  const sent: { id?: string; title?: string }[] = [];
  manager.setSender((notice) => (sent.push(notice), true));
  const workspaceA = manager.ask(
    { ...card, title: "Workspace A", dedupeKey: "prompt-a" },
    { safeActionId: "not-now", scope: "workspace-a" },
  );
  manager.ask(
    { ...card, title: "Workspace B", dedupeKey: "prompt-b" },
    { safeActionId: "not-now", scope: "workspace-b" },
  );
  manager.ask(
    { ...card, title: "Global prompt", dedupeKey: "prompt-global" },
    { safeActionId: "not-now" },
  );
  sent.length = 0;

  manager.resendPending("workspace-a");
  assert.deepEqual(sent.map((notice) => notice.title).sort(), [
    "Global prompt",
    "Workspace A",
  ]);

  manager.settleAllSafe();
  await workspaceA;
});
