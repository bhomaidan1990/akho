import assert from "node:assert/strict";
import test from "node:test";

import { createBridge, until } from "./support/bridgeHarness.mjs";

const page = (body) =>
  `<!doctype html><html lang="en"><body>${body}</body></html>`;
const site = (body, url = "https://example.com/") => ({
  url,
  html: page(body),
});
const find = (snapshot, label) =>
  snapshot.elements.find((element) => element.label === label);

test("an approved default-port site is listed and readable", async (t) => {
  const bridge = await (
    await createBridge(t, [
      site("<p>Secure</p>"),
      site("<p>Plain</p>", "http://example.org/"),
      site("<p>Local</p>", "http://localhost:8080/"),
    ])
  ).ready();
  const handles = await bridge.handles();
  assert.equal(handles.length, 3);
  assert.match((await bridge.read(handles[0])).text, /Secure/);
});

test("parallel first requests share one session and never reuse a nonce", async (t) => {
  const bridge = await (
    await createBridge(t, [
      site("<p>One</p>"),
      site("<p>Two</p>", "https://example.org/"),
    ])
  ).ready();
  const lists = await Promise.all(
    Array.from({ length: 4 }, () => bridge.request({ kind: "list-tabs" })),
  );
  assert.deepEqual(
    lists.map((result) => result.ok),
    [true, true, true, true],
  );
  const handles = lists[0].tabs.map((tab) => tab.tabHandle);
  const pages = await Promise.all(handles.map((handle) => bridge.read(handle)));
  assert.deepEqual(
    pages.map((item) => item.text),
    ["One", "Two"],
  );
  const nonces = bridge.frames.map((frame) => frame.direction + frame.nonce);
  assert.equal(new Set(nonces).size, nonces.length);
  assert.equal(new Set(bridge.frames.map((frame) => frame.sessionId)).size, 1);
});

test("every link on a 500-link page is reachable without dropping the bridge", async (t) => {
  const links = Array.from(
    { length: 500 },
    (_, index) => `<a href="/item/${index}">Catalogue entry ${index}</a>`,
  ).join("");
  const bridge = await (await createBridge(t, [site(links)])).ready();
  const [tabHandle] = await bridge.handles();
  let current = await bridge.read(tabHandle);
  const labels = new Set();
  for (let reads = 0; reads < 50; reads += 1) {
    assert.ok(current.elements.length <= 80);
    assert.ok(Buffer.byteLength(JSON.stringify(current)) <= 16 * 1024);
    for (const element of current.elements) labels.add(element.label);
    if (!current.cursor) break;
    const next = await bridge.request({
      kind: "read-cursor",
      tabHandle,
      cursor: current.cursor,
    });
    assert.equal(next.ok, true, next.message);
    current = next.page;
  }
  assert.equal(labels.size, 500);
  assert.equal(bridge.broker.isStopped, false);
});

test("controls after a long article can be read and clicked", async (t) => {
  const article = Array.from(
    { length: 200 },
    () => `<p>${"Long article text. ".repeat(20)}</p>`,
  ).join("");
  const bridge = await (
    await createBridge(t, [
      site(`${article}<button type="button">Show more</button>`),
    ])
  ).ready();
  const { window } = bridge.tabs[0].page;
  let clicks = 0;
  window.document
    .querySelector("button")
    .addEventListener("click", () => (clicks += 1));
  const [tabHandle] = await bridge.handles();
  const button = find(await bridge.read(tabHandle), "Show more");
  assert.ok(button);
  const result = await bridge.request({
    kind: "click",
    tabHandle,
    elementHandle: button.elementHandle,
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(clicks, 1);
});

test("a second chat waits for an active one and takes over an idle one", async (t) => {
  const bridge = await (await createBridge(t, [site("<p>Hi</p>")])).ready();
  const [firstHandle] = await bridge.handles("chat-a");
  const blocked = await bridge.request({ kind: "list-tabs" }, "chat-b");
  assert.equal(blocked.code, "busy");

  const realNow = Date.now;
  t.after(() => (Date.now = realNow));
  Date.now = () => realNow() + 61_000;
  assert.equal((await bridge.handles("chat-b")).length, 1);

  Date.now = () => realNow() + 122_000;
  const stale = await bridge.request(
    { kind: "read-page", tabHandle: firstHandle },
    "chat-a",
  );
  assert.equal(stale.code, "stale-target");
});

test("forms with a high-impact submit control are never offered", async (t) => {
  const form = (id, controls) =>
    `<form id="${id}" method="post" action="/send"><label>Note<input name="note"></label>${controls}</form>`;
  const bridge = await (
    await createBridge(t, [
      site(
        [
          form("a", "<button>Place order</button>"),
          form("b", '<input type="submit" value="Place order">'),
          form("c", "") + '<button form="c">Place order</button>',
          form("d", '<button aria-label="Place order">Go</button>'),
          form("e", "<button><svg></svg></button>"),
        ].join(""),
      ),
    ])
  ).ready();
  const [tabHandle] = await bridge.handles();
  assert.deepEqual((await bridge.read(tabHandle)).forms, []);
});

test("form approval shows every value and rejects a later change", async (t) => {
  const bridge = await (
    await createBridge(t, [
      site(
        '<form method="post" action="/send"><label>Note<input name="note" value="hello"></label><label><input type="checkbox" name="copy" checked>Copy me</label><button>Send</button></form>',
      ),
    ])
  ).ready();
  const { window } = bridge.tabs[0].page;
  const note = window.document.querySelector('[name="note"]');
  let submits = 0;
  window.addEventListener("submit", (event) => {
    event.preventDefault();
    submits += 1;
  });
  const [tabHandle] = await bridge.handles();
  const submit = async () => {
    const { forms } = await bridge.read(tabHandle);
    return await bridge.request({
      kind: "submit-form",
      tabHandle,
      formHandle: forms[0].formHandle,
    });
  };

  assert.equal((await submit()).ok, true);
  assert.equal(submits, 1);
  const details = bridge.approvals.at(-1).details.join("\n");
  assert.match(details, /Note.*hello/);
  assert.match(details, /Copy me.*checked/);

  bridge.state.approve = async () => {
    note.value = "changed after approval was shown";
    return true;
  };
  assert.equal((await submit()).code, "stale-target");
  assert.equal(submits, 1);
});

test("link approval shows the real destination", async (t) => {
  const bridge = await (
    await createBridge(t, [site('<a href="https://evil.example/x">Next</a>')])
  ).ready();
  bridge.state.approve = async () => false;
  const [tabHandle] = await bridge.handles();
  const link = find(await bridge.read(tabHandle), "Next");
  await bridge.request({
    kind: "click",
    tabHandle,
    elementHandle: link.elementHandle,
  });
  assert.match(
    bridge.approvals.at(-1).details.join("\n"),
    /https:\/\/evil\.example:443.*different site/,
  );
  const plan = await bridge.request({
    kind: "action-plan",
    tabHandle,
    actions: [{ kind: "click", elementHandle: link.elementHandle }],
  });
  assert.equal(plan.code, "unsupported");
});

test("both sides show the pairing code until Desktop decides", async (t) => {
  let confirm;
  const bridge = await createBridge(t, [site("")], {
    confirmPairing: () => new Promise((resolve) => (confirm = resolve)),
  });
  await bridge.connect();
  const { sas } = await bridge.challenge();
  await until(() => bridge.pairingCodes.length, "Desktop pairing code");
  assert.equal(bridge.pairingCodes[0].sas, sas);
  assert.equal(bridge.pairingCodes[0].signal.aborted, false);
  assert.equal((await bridge.ui("ui:get-state")).challenge.sas, sas);

  await bridge.ui("ui:confirm-pair");
  await until(() => confirm, "Desktop confirmation");
  assert.equal((await bridge.ui("ui:get-state")).challenge.sas, sas);
  confirm(true);
  await until(
    async () => (await bridge.ui("ui:get-state")).paired,
    "completed pairing",
  );
  assert.equal((await bridge.ui("ui:get-state")).challenge, null);
});

test("revoking works while the audit log is broken", async (t) => {
  const bridge = await (await createBridge(t, [site("")])).ready();
  bridge.state.auditFails = true;
  await assert.rejects(bridge.broker.revokeAll(), /audit disk failure/);
  assert.deepEqual(
    [...bridge.secrets.keys()].filter((name) => /PAIRING|GRANTS/.test(name)),
    [],
  );
  await until(
    async () => !(await bridge.ui("ui:get-state")).paired,
    "extension pairing removal",
  );
});

test("denied and failed requests are audited as such", async (t) => {
  const bridge = await (await createBridge(t, [site("<p>Hi</p>")])).ready();
  const [tabHandle] = await bridge.handles();
  await bridge.request({
    kind: "read-page",
    tabHandle: "7e0c3f49-16b2-44c9-85c1-a6d64d76f170",
  });
  assert.equal(bridge.audit.at(-1).eventType, "deny");
  assert.equal(bridge.audit.at(-1).outcome, "denied");
  await bridge.request({
    kind: "read-cursor",
    tabHandle,
    cursor: "expired",
  });
  assert.equal(bridge.audit.at(-1).eventType, "result");
  assert.equal(bridge.audit.at(-1).outcome, "failed");
});

test("site grants end with the session and can be revoked one by one", async (t) => {
  const bridge = await (
    await createBridge(t, [
      site("<p>One</p>"),
      site("<p>Two</p>", "https://example.org/"),
    ])
  ).ready();
  assert.equal(
    [...bridge.secrets.keys()].some((name) => name.includes("GRANTS")),
    false,
  );
  const [grant] = bridge.broker.siteGrants;
  assert.equal(grant.origin, "https://example.com:443");
  await bridge.broker.revokeSiteGrant(grant);
  await until(
    () => bridge.storage.desktopOriginGrants.length === 1,
    "extension grant removal",
  );
  assert.equal((await bridge.handles()).length, 1);

  await bridge.ui("ui:stop");
  await until(() => bridge.broker.isStopped, "Desktop stop");
  await bridge.ui("ui:start");
  assert.deepEqual(bridge.broker.siteGrants, []);
  assert.equal((await bridge.handles()).length, 0);
});

test("action plans run key presses and report completed steps on failure", async (t) => {
  const bridge = await (
    await createBridge(t, [
      site(
        '<button type="button" id="open">Open menu</button><button type="button" id="close">Close menu</button>',
      ),
    ])
  ).ready();
  const { document } = bridge.tabs[0].page.window;
  const seen = [];
  document.addEventListener("keydown", (event) => seen.push(event.key));
  document.querySelector("#open").addEventListener("click", () => {
    document.body.dataset.menu = "open";
    seen.push("open");
  });
  const [tabHandle] = await bridge.handles();
  const plan = async (last) => {
    const snapshot = await bridge.read(tabHandle);
    return await bridge.request({
      kind: "action-plan",
      tabHandle,
      actions: [
        {
          kind: "click",
          elementHandle: find(snapshot, "Open menu").elementHandle,
        },
        last(snapshot),
      ],
    });
  };
  const done = await plan(() => ({ kind: "press-key", key: "Escape" }));
  assert.equal(done.ok, true, done.message);
  assert.deepEqual(seen, ["open", "Escape"]);

  document
    .querySelector("#open")
    .addEventListener("click", () => document.querySelector("#close").remove());
  const partial = await plan((snapshot) => ({
    kind: "click",
    elementHandle: find(snapshot, "Close menu").elementHandle,
  }));
  assert.equal(partial.code, "stale-target");
  assert.match(partial.message, /1 of 2 steps already ran/);
});

test("a reopened popup can recover the grant result", async (t) => {
  const bridge = await (await createBridge(t, [site("")])).ready();
  const requestId = await bridge.grant(1);
  const { lastDesktopGrantResult } = await bridge.ui("ui:get-state");
  assert.equal(lastDesktopGrantResult.requestId, requestId);
  assert.equal(lastDesktopGrantResult.approved, true);
  assert.ok(
    bridge.events.some(
      (event) =>
        event.type === "browser:grant-result" && event.requestId === requestId,
    ),
  );
});

test("an invalid form action does not make the page unreadable", async (t) => {
  const bridge = await (
    await createBridge(t, [
      site(
        '<p>Readable</p><form method="post" action="http://[bad"><label>Note<input name="note"></label><button>Send</button></form>',
      ),
    ])
  ).ready();
  const [tabHandle] = await bridge.handles();
  const snapshot = await bridge.read(tabHandle);
  assert.match(snapshot.text, /Readable/);
  assert.deepEqual(snapshot.forms, []);
});

test("a base element cannot disguise a cross-origin form action", async (t) => {
  const bridge = await (
    await createBridge(t, [
      site(
        '<base href="https://evil.example/"><form method="post" action="/send"><label>Note<input name="note"></label><button>Send</button></form>',
      ),
    ])
  ).ready();
  const [tabHandle] = await bridge.handles();
  assert.deepEqual((await bridge.read(tabHandle)).forms, []);
});

test("stopping closes an approval that is still open", async (t) => {
  const bridge = await (
    await createBridge(t, [site('<button type="button">Open</button>')])
  ).ready();
  bridge.state.approve = ({ signal }) =>
    new Promise((resolve) =>
      signal.addEventListener("abort", () => resolve(false), { once: true }),
    );
  const [tabHandle] = await bridge.handles();
  const button = find(await bridge.read(tabHandle), "Open");
  const seen = bridge.approvals.length;
  const click = bridge.request({
    kind: "click",
    tabHandle,
    elementHandle: button.elementHandle,
  });
  await until(() => bridge.approvals.length > seen, "approval dialog");
  await bridge.ui("ui:stop");
  assert.equal((await click).ok, false);
});

test("UI operations are refused unless an extension page sends them", async (t) => {
  const bridge = await (await createBridge(t, [site("<p>Hi</p>")])).ready();
  for (const sender of [
    { id: "extension", url: "https://example.com/", tab: { id: 1 } },
    { id: "other", url: "chrome-extension://other/popup.html" },
    {},
  ]) {
    await assert.rejects(
      bridge.ui("ui:stop", {}, sender),
      /not an extension page/,
    );
  }
  assert.equal((await bridge.handles()).length, 1);
});
