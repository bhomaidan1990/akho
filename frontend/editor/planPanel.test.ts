import assert from "node:assert/strict";
import test from "node:test";
import { renderPlanPanel } from "./planPanel.ts";

test("bottom panel Plan card keeps exact wording rows and actions", () => {
  const html = renderPlanPanel({
    sessionId: "s1",
    completed: 1,
    total: 3,
    markdownPath: ".continue/plans/p1/PLAN.md",
    showAction: true,
    actionLabel: "Start",
    tasks: [
      { id: "1", title: "Rename <port>", status: "completed" },
      { id: "2", title: "Verify", status: "in_progress" },
      { id: "3", title: "Document", status: "pending" },
    ],
  });
  assert.match(html, /Plan 1 of 3 done/);
  assert.match(html, /Open PLAN\.md/);
  assert.match(html, /aria-valuenow="1"/);
  assert.match(html, /Rename &lt;port&gt;/);
  assert.match(html, />Done</);
  assert.match(html, />Running</);
  assert.match(html, />Pending</);
  assert.match(html, /data-plan-start/);
  assert.doesNotMatch(html, /Implementation Plan|Edit plan|planning chat/);
});

test("no plan renders empty state, live rerender updates progress", () => {
  assert.match(renderPlanPanel(undefined), /No plan in this session yet/);
  const before = renderPlanPanel({
    sessionId: "s1",
    completed: 0,
    total: 1,
    showAction: false,
    tasks: [{ id: "1", title: "Task", status: "pending" }],
  });
  const after = renderPlanPanel({
    sessionId: "s1",
    completed: 1,
    total: 1,
    showAction: false,
    tasks: [{ id: "1", title: "Task", status: "completed" }],
  });
  assert.match(before, /Plan 0 of 1 done/);
  assert.match(after, /Plan 1 of 1 done/);
  assert.match(after, /is-completed/);
});
